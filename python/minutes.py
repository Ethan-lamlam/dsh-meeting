"""Generate the two-page meeting minutes from a dsh-meeting transcript.

Input : <session>/transcript.txt (already produced by the recorder)
Output: <Meeting>/<行业> - <项目> - <交流人> - <日期>/
  <项目>-逐问逐答.html
  <项目>-结构化信息.html
  <项目>-原始文字记录.txt
  <项目>-归档信息.json

Uses the DeepSeek API key already configured for DeepSeek Harness.
"""

import argparse
import html
import json
import os
import re
import sys
import urllib.request
from datetime import datetime

API = "https://api.deepseek.com/chat/completions"
CSS_FALLBACK = """
:root{--accent:#03577F;--ink:#333;--muted:#777}
body{font-family:KaiTi,"楷体",STKaiti,"Microsoft YaHei",serif;font-size:15px;line-height:1.7;color:var(--ink);background:#fff;max-width:920px;margin:0 auto;padding:32px 28px}
h1{color:var(--accent);font-size:26px;margin:0 0 6px}
h2{color:var(--accent);font-size:19px;margin:26px 0 10px;border-bottom:1px solid #e6e6e6;padding-bottom:6px}
.meta{color:var(--muted);font-size:13px;margin-bottom:22px}
.qa{margin:0 0 16px;padding-left:12px;border-left:2px solid #eef3f6}
.qa .q{color:var(--accent);font-weight:bold;margin:0 0 4px}
.qa .a{margin:0}
.point{margin:0 0 12px}
.point b{color:#111}
ol.points{padding-left:22px;margin:6px 0}
ol.points li{margin:5px 0}
table{border-collapse:collapse;width:100%;margin:10px 0 18px;font-size:14px}
th,td{border:1px solid #e3e3e3;padding:7px 9px;text-align:left;vertical-align:top}
th{background:#f6fafc;color:var(--accent)}
.nav{margin:26px 0 0;padding-top:12px;border-top:1px solid #eee;font-size:13px}
a{color:var(--accent)}
.note{font-size:12px;color:var(--muted)}
"""

SPEAKER_LABEL = re.compile(r"^(本地|对方|说话人\s*\d+|SPEAKER_\d+|未知|unknown)$", re.I)


def load_key():
    path = os.path.join(os.environ.get("DSH_HOME") or os.path.expanduser("~/.dsh"), ".credentials.yaml")
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            m = re.match(r"\s*DEEPSEEK_API_KEY:\s*(\S+)", line)
            if m:
                return m.group(1).strip().strip("'\"")
    raise SystemExit("DEEPSEEK_API_KEY not found in credentials")


def chat(key, messages, max_tokens=8000):
    body = json.dumps({
        "model": "deepseek-chat",
        "messages": messages,
        "temperature": 0.2,
        "max_tokens": max_tokens,
        "response_format": {"type": "json_object"},
    }).encode("utf-8")
    req = urllib.request.Request(API, data=body, headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=300) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return data["choices"][0]["message"]["content"]


PROMPT = """你是会议纪要编辑。下面是一场会议的完整转写（带时间戳和说话人）。请严格按 JSON 输出，不要输出 JSON 以外的内容。

字段：
- title: 会议标题（项目名）
- date: 留空字符串（日期由系统填写，不要猜）
- attendees: 参与人数组，只填真实姓名或称呼；不要填 本地、对方、说话人1 这类转写标签
- qa: 逐问逐答数组，每项 {"q": "问题", "a": "回答"}。按对话顺序，一问一答；只有连续陈述时 q 写 "补充陈述"。删除口语赘词，保留否定、条件、数字、阶段；回答中的关键数字与结论用 **加粗** 包裹。
- points: 结构化信息数组，每项 {"title": "第一点：市场与行业", "items": ["...", "..."]}。按材料覆盖市场/竞对/技术/商业化/融资/团队/行动等；不要编造。
- glossary: 名词解释数组，每项 {"term":"", "explain":"一句定义", "metaphor":"一句简单比喻"}，只收行业小白需要理解的词，可空。
- notes: 备注数组，可空。

要求：保留原文信息与限定（"公司认为""预计"等），不把评价写成事实；数字不擅自换算。"""


def call_model(key, transcript):
    content = chat(key, [
        {"role": "system", "content": PROMPT},
        {"role": "user", "content": "转写如下：\n\n" + transcript[-60000:]},
    ])
    return json.loads(content)


def esc(value):
    return html.escape(str(value or ""))


def rich(value):
    text = esc(value)
    return re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", text)


def page_qa(data, css, other):
    qa = data.get("qa") or []
    notes = data.get("notes") or []
    blocks = []
    for item in qa:
        blocks.append(f'<div class="qa"><p class="q">问：{rich(item.get("q", ""))}</p><p class="a">答：{rich(item.get("a", ""))}</p></div>')
    note_html = ""
    if notes:
        note_html = "<h2>备注</h2>" + "".join(f'<p class="note">[{i+1}] {rich(n)}</p>' for i, n in enumerate(notes))
    return f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>{esc(data.get('title'))}-逐问逐答</title><style>{css}</style></head><body>
<h1>{esc(data.get('title'))} · 逐问逐答</h1>
<div class="meta">{esc(data.get('date'))}{(" · 参与人：" + esc("、".join(data.get("attendees")))) if data.get("attendees") else ""}</div>
{''.join(blocks) if blocks else '<p>（未生成问答）</p>'}
{note_html}
<div class="nav">→ <a href="{esc(other)}">结构化信息</a></div>
</body></html>"""


def page_struct(data, css, other):
    points = data.get("points") or []
    glossary = data.get("glossary") or []
    sections = []
    for p in points:
        items = p.get("items") or []
        lis = "".join(f"<li>{rich(x)}</li>" for x in items)
        sections.append(f'<h2>{esc(p.get("title"))}</h2><ol class="points">{lis}</ol>')
    gl = ""
    if glossary:
        rows = "".join(f'<tr><td>{esc(g.get("term"))}</td><td>{rich(g.get("explain"))}</td><td>{rich(g.get("metaphor"))}</td></tr>' for g in glossary)
        gl = f'<h2>名词解释</h2><table><thead><tr><th>关键名词</th><th>一句解释</th><th>一句简单比喻</th></tr></thead><tbody>{rows}</tbody></table>'
    return f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>{esc(data.get('title'))}-结构化信息</title><style>{css}</style></head><body>
<h1>{esc(data.get('title'))} · 结构化信息</h1>
<div class="meta">{esc(data.get('date'))}{(" · 参与人：" + esc("、".join(data.get("attendees")))) if data.get("attendees") else ""}</div>
{''.join(sections) if sections else '<p>（未生成结构化内容）</p>'}
{gl}
<div class="nav">→ <a href="{esc(other)}">返回逐问逐答</a></div>
</body></html>"""


def safe(name):
    return re.sub(r'[\\/:*?"<>|]', "_", (name or "").strip()) or ""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", required=True)
    ap.add_argument("--project", required=True)
    ap.add_argument("--industry", default="")
    ap.add_argument("--people", default="")
    ap.add_argument("--date", default="")
    ap.add_argument("--root", default=r"D:\Zihan\2026项目文件\Meeting")
    args = ap.parse_args()

    session = args.dir
    tpath = os.path.join(session, "transcript.txt")
    if not os.path.exists(tpath):
        print(json.dumps({"event": "error", "error": "transcript.txt not found"}, ensure_ascii=False))
        return 1
    with open(tpath, "r", encoding="utf-8") as fh:
        transcript = fh.read().strip()
    if len(transcript) < 20:
        print(json.dumps({"event": "error", "error": "transcript too short"}, ensure_ascii=False))
        return 1

    css_path = os.environ.get("MEETING_CSS") or r"C:\Users\Ethan\.codex\skills\meeting-skill\assets\minutes.css"
    css = open(css_path, "r", encoding="utf-8").read() if os.path.exists(css_path) else CSS_FALLBACK

    key = load_key()
    data = call_model(key, transcript)

    project = safe(args.project) or "未命名项目"
    industry = safe(args.industry)
    if args.people:
        attendees = [p.strip() for p in re.split(r"[、,，]", args.people) if p.strip()]
    else:
        attendees = [a for a in (data.get("attendees") or []) if not SPEAKER_LABEL.match(str(a).strip())]
    people = safe("、".join(attendees))

    day = (args.date or "").strip() or datetime.now().strftime("%Y-%m-%d")
    data["title"] = data.get("title") or project
    data["date"] = day
    data["attendees"] = attendees

    folder_name = " - ".join([x for x in [industry, project, people, day] if x])
    out_dir = os.path.join(args.root, folder_name)
    os.makedirs(out_dir, exist_ok=True)

    f_qa = f"{project}-逐问逐答.html"
    f_st = f"{project}-结构化信息.html"
    with open(os.path.join(out_dir, f_qa), "w", encoding="utf-8") as fh:
        fh.write(page_qa(data, css, f_st))
    with open(os.path.join(out_dir, f_st), "w", encoding="utf-8") as fh:
        fh.write(page_struct(data, css, f_qa))
    with open(os.path.join(out_dir, f"{project}-原始文字记录.txt"), "w", encoding="utf-8") as fh:
        fh.write(transcript + "\n")
    meta = {"project": project, "industry": industry, "people": people, "date": day, "session": session, "files": [f_qa, f_st]}
    with open(os.path.join(out_dir, f"{project}-归档信息.json"), "w", encoding="utf-8") as fh:
        json.dump(meta, fh, ensure_ascii=False, indent=2)

    print(json.dumps({"event": "done", "dir": out_dir, "qa": f_qa, "struct": f_st}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
