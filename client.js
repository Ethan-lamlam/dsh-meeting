/**
 * dsh-meeting — browser half.
 *
 * Right-sidebar "会议" tab: start/stop a local dual-track recording and watch
 * the near-real-time transcript. Transcripts are written to
 * D:\Zihan\2026项目文件\Meeting\_录音\<时间>\ by the host half.
 */
window.__ModuleLoader__.load({
  id: "dsh-meeting",
  factory: (require) => {
    const React = require("react");
    const h = React.createElement;

    const TAB_ID = "dsh-meeting-tab";
    const TAB_KIND = "meeting";
    const API = "/meeting/api";
    const inject = ["slots", "sidebarRight", "sidebarRightTabs"];

    const pad = (n) => String(n).padStart(2, "0");
    const clock = (sec) => {
      const s = Math.max(0, Math.floor(sec || 0));
      return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
    };

    async function readJson(res) {
      const text = await res.text();
      if (!text) {
        throw new Error(`HTTP ${res.status}：服务端未返回内容，通常是宿主端插件还没重启加载`);
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`HTTP ${res.status}：返回内容不是 JSON（${text.slice(0, 120)}）`);
      }
    }

    function MeetingPane() {
      const [status, setStatus] = React.useState({ state: "idle", segments: [] });
      const [source, setSource] = React.useState("both");
      const [engine, setEngine] = React.useState("whisper");
      const [busy, setBusy] = React.useState(false);
      const [copied, setCopied] = React.useState(false);
      const [showForm, setShowForm] = React.useState(false);
      const [form, setForm] = React.useState(() => {
        try {
          const saved = JSON.parse(localStorage.getItem("dsh-meeting-form") || "{}");
          return { project: saved.project || "", industry: saved.industry || "", people: saved.people || "", date: saved.date || "", dir: saved.dir || "" };
        } catch {
          return { project: "", industry: "", people: "", date: "", dir: "" };
        }
      });
      const [minutesBusy, setMinutesBusy] = React.useState(false);
      const [minutesError, setMinutesError] = React.useState("");
      const [minutesResult, setMinutesResult] = React.useState(null);
      const [importing, setImporting] = React.useState(false);
      const [sessions, setSessions] = React.useState([]);
      const fileRef = React.useRef(null);
      const [error, setError] = React.useState("");
      const listRef = React.useRef(null);

      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          try {
            const res = await fetch(`${API}/status`);
            const data = await readJson(res);
            if (alive) setStatus(data || { state: "idle", segments: [] });
          } catch (e) {
            if (alive) setError(String((e && e.message) || e));
          }
        };
        load();
        const timer = setInterval(load, 1500);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);

      React.useEffect(() => {
        const el = listRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      }, [status.segmentCount, status.segments]);

      const act = async (what) => {
        if (busy) return;
        setBusy(true);
        setError("");
        try {
          const res = await fetch(`${API}/${what}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ source, engine }),
          });
          const data = await readJson(res);
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          setStatus(data);
        } catch (e) {
          setError(String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };

      React.useEffect(() => {
        try { localStorage.setItem("dsh-meeting-form", JSON.stringify(form)); } catch { /* ignore */ }
      }, [form]);

      const pauseToggle = async () => {
        try {
          const res = await fetch(`${API}/pause`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ paused: !status.paused }),
          });
          setStatus(await readJson(res));
        } catch (e) {
          setError(String((e && e.message) || e));
        }
      };

      const handleImport = async (event) => {
        const file = event.target.files && event.target.files[0];
        event.target.value = "";
        if (!file) return;
        setImporting(true);
        setError("");
        try {
          const res = await fetch(`${API}/import`, {
            method: "POST",
            headers: {
              "content-type": "application/octet-stream",
              "x-filename": encodeURIComponent(file.name),
              "x-engine": engine,
            },
            body: file,
          });
          const data = await readJson(res);
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          setStatus(data);
        } catch (e) {
          setError(String((e && e.message) || e));
        } finally {
          setImporting(false);
        }
      };

      React.useEffect(() => {
        if (!showForm) return;
        fetch(`${API}/sessions`)
          .then(readJson)
          .then((d) => setSessions(d.sessions || []))
          .catch(() => {});
      }, [showForm]);

      const submitMinutes = async () => {
        if (minutesBusy || !form.project.trim()) return;
        setMinutesBusy(true);
        setMinutesError("");
        setMinutesResult(null);
        try {
          const res = await fetch(`${API}/minutes`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(form),
          });
          const data = await readJson(res);
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          setMinutesResult(data);
        } catch (e) {
          setMinutesError(String((e && e.message) || e));
        } finally {
          setMinutesBusy(false);
        }
      };

      const recording = status.state === "recording";
      const starting = status.state === "starting";
      const stopping = status.state === "stopping";
      const segments = status.segments || [];
      const inputStyle = {
        height: "24px", padding: "0 8px", borderRadius: "6px",
        border: "1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.3))",
        background: "transparent", color: "inherit", font: "inherit", fontSize: "12px", outline: "none",
      };

      const btn = (label, onClick, opts = {}) =>
        h("button", {
          type: "button",
          onClick,
          disabled: busy || opts.disabled,
          style: {
            height: "28px", padding: "0 10px", borderRadius: "8px", font: "inherit", fontSize: "12px",
            cursor: busy || opts.disabled ? "default" : "pointer",
            border: `1px solid ${opts.danger ? "var(--dsw-alias-state-error-primary, #d64545)" : "var(--dsw-alias-border-secondary, rgba(127,127,127,0.3))"}`,
            background: opts.primary ? "var(--dsw-alias-state-business-primary, #3b6ef6)" : "transparent",
            color: opts.primary ? "#fff" : opts.danger ? "var(--dsw-alias-state-error-primary, #d64545)" : "inherit",
            opacity: busy || opts.disabled ? 0.55 : 1,
            whiteSpace: "nowrap",
          },
        }, label);

      return h(
        "div",
        { style: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0, fontSize: "12px" } },

        // controls
        h("div", {
          style: {
            display: "flex", alignItems: "center", gap: "8px", padding: "8px",
            borderBottom: "1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.2))", flexShrink: 0,
          },
        },
          h("span", {
            style: { color: recording ? "#d64545" : "var(--dsw-alias-label-secondary, #888)", fontWeight: 600, minWidth: "64px" },
          }, recording ? `● ${clock(status.elapsed)}` : status.state === "importing" ? "导入转写中…" : status.state === "done" ? "已完成" : status.state === "error" ? "出错" : "待机"),
          h("span", { style: { color: "var(--dsw-alias-label-tertiary, #999)" } },
            status.device ? `ASR ${status.device}` : ""),
          h("span", { style: { flex: 1 } }),
          recording
            ? h(React.Fragment, null,
                btn(status.paused ? "继续" : "暂停", pauseToggle, { disabled: stopping }),
                btn("停止", () => act("stop"), { danger: true, disabled: stopping }),
              )
            : h(React.Fragment, null,
                btn("开始录音", () => act("start"), { primary: true, disabled: starting || stopping || importing }),
                btn(importing ? "导入中…" : "导入录音", () => fileRef.current && fileRef.current.click(), { disabled: importing || starting || stopping }),
                btn("生成纪要", () => setShowForm((v) => !v), { disabled: minutesBusy }),
              ),
        ),

        // hidden import picker
        h("input", { ref: fileRef, type: "file", accept: "audio/*,video/mp4,.m4a,.mp3,.wav,.flac,.ogg", style: { display: "none" }, onChange: handleImport }),

        // source selector
        h("div", { style: { display: "flex", gap: "6px", padding: "6px 8px", alignItems: "center" } },
          h("span", { style: { color: "var(--dsw-alias-label-tertiary, #999)" } }, "音源"),
          ...[["both", "麦克风+系统"], ["mic", "仅麦克风"], ["system", "仅系统"]].map(([value, label]) =>
            h("button", {
              key: value,
              type: "button",
              disabled: recording || busy,
              onClick: () => setSource(value),
              style: {
                border: "1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.3))",
                background: source === value ? "var(--dsw-alias-interactive-bg-active, rgba(127,127,127,0.16))" : "transparent",
                color: "inherit", borderRadius: "6px", padding: "2px 8px", font: "inherit", fontSize: "12px",
                cursor: recording || busy ? "default" : "pointer",
              },
            }, label)),
        ),

        // engine selector
        h("div", { style: { display: "flex", gap: "6px", padding: "0 8px 6px", alignItems: "center" } },
          h("span", { style: { color: "var(--dsw-alias-label-tertiary, #999)" } }, "引擎"),
          ...[["whisper", "Whisper large-v3（快）"], ["funasr", "Fun-ASR-Nano（准）"]].map(([value, label]) =>
            h("button", {
              key: value,
              type: "button",
              disabled: recording || busy || (value === "funasr" && status.funasr === false),
              onClick: () => setEngine(value),
              style: {
                border: "1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.3))",
                background: engine === value ? "var(--dsw-alias-interactive-bg-active, rgba(127,127,127,0.16))" : "transparent",
                color: "inherit", borderRadius: "6px", padding: "2px 8px", font: "inherit", fontSize: "12px",
                cursor: recording || busy ? "default" : "pointer",
                opacity: value === "funasr" && status.funasr === false ? 0.45 : 1,
              },
            }, label)),
        ),

        showForm
          ? h("div", { style: { display: "flex", flexDirection: "column", gap: "6px", padding: "6px 8px", borderBottom: "1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.2))" } },
              h("select", { value: form.dir || "", onChange: (e) => setForm({ ...form, dir: e.target.value }), style: inputStyle },
                h("option", { value: "" }, "最近一次录音"),
                sessions.map((s) => h("option", { key: s.dir, value: s.dir }, s.name)),
              ),
              h("input", { placeholder: "项目名称（必填）", value: form.project, onChange: (e) => setForm({ ...form, project: e.target.value }), style: inputStyle }),
              h("input", { placeholder: "行业（可空）", value: form.industry, onChange: (e) => setForm({ ...form, industry: e.target.value }), style: inputStyle }),
              h("input", { placeholder: "交流人（可空，用、分隔）", value: form.people, onChange: (e) => setForm({ ...form, people: e.target.value }), style: inputStyle }),
              h("input", { type: "date", value: form.date, onChange: (e) => setForm({ ...form, date: e.target.value }), style: inputStyle, title: "会议日期，默认今天" }),
              h("div", { style: { display: "flex", alignItems: "center", gap: "6px" } },
                h("button", {
                  type: "button",
                  disabled: minutesBusy || !form.project.trim(),
                  onClick: submitMinutes,
                  style: {
                    height: "26px", padding: "0 10px", borderRadius: "7px", border: "1px solid var(--dsw-alias-state-business-primary, #3b6ef6)",
                    background: "var(--dsw-alias-state-business-primary, #3b6ef6)", color: "#fff", font: "inherit", fontSize: "12px",
                    cursor: minutesBusy || !form.project.trim() ? "default" : "pointer", opacity: minutesBusy || !form.project.trim() ? 0.6 : 1,
                  },
                }, minutesBusy ? "生成中…（约 1 分钟）" : "开始生成"),
                minutesError ? h("span", { style: { color: "#d64545", fontSize: "11px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, minutesError) : null,
              ),
              minutesResult
                ? h("div", { style: { fontSize: "11px", color: "var(--dsw-alias-label-secondary, #888)", wordBreak: "break-all", display: "flex", gap: "6px", alignItems: "center" } },
                    h("span", { style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } }, "已生成：" + minutesResult.dir),
                    h("button", {
                      type: "button",
                      onClick: () => { fetch(`${API}/reveal`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dir: minutesResult.dir }) }).catch(() => {}); },
                      style: { border: "1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.3))", background: "transparent", color: "inherit", borderRadius: "6px", padding: "0 6px", height: "20px", font: "inherit", fontSize: "11px", cursor: "pointer", flexShrink: 0 },
                    }, "打开文件夹"))
                : null,
            )
          : null,

        // transcript
        h("div", {
          ref: listRef,
          style: { flex: 1, minHeight: 0, overflow: "auto", padding: "6px 10px", lineHeight: 1.65 },
        },
          segments.length === 0
            ? h("div", { style: { color: "var(--dsw-alias-label-tertiary, #999)", padding: "8px 0" } },
                recording ? "正在听…说话后几秒内出现文字" : "点「开始录音」开始")
            : segments.map((s, i) =>
                h("div", { key: `${s.start}-${i}`, style: { display: "flex", gap: "6px", marginBottom: "2px" } },
                  h("span", { style: { color: "var(--dsw-alias-label-tertiary, #999)", flexShrink: 0 } }, clock(s.start)),
                  h("span", {
                    style: {
                      flexShrink: 0,
                      color: s.track === "system" ? "#3b6ef6" : "#2e9e5b",
                      minWidth: "28px",
                    },
                  }, s.speaker || (s.track === "system" ? "对方" : "本地")),
                  h("span", { style: { flex: 1 } }, s.text))),
        ),

        // footer
        h("div", {
          style: {
            padding: "6px 10px", borderTop: "1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.2))",
            color: "var(--dsw-alias-label-tertiary, #999)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
          },
          title: status.dir || "",
        },
          error
            ? h("span", { style: { color: "#d64545" } }, error)
            : status.state === "done" && status.dir
              ? h("span", { style: { display: "inline-flex", alignItems: "center", gap: "6px", minWidth: 0 } },
                  h("span", { style: { overflow: "hidden", textOverflow: "ellipsis" } }, "已保存：" + status.dir),
                  h("button", {
                    type: "button",
                    onClick: async () => {
                      try {
                        await navigator.clipboard.writeText("把最近一次会议生成纪要，按 meeting-skill 的两页流程输出并归档。");
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                      } catch { /* ignore */ }
                    },
                    style: {
                      border: "1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.3))",
                      background: "transparent", color: "inherit", borderRadius: "6px",
                      padding: "0 6px", height: "20px", font: "inherit", fontSize: "11px", cursor: "pointer", flexShrink: 0,
                    },
                  }, copied ? "已复制" : "复制指令"))
              : status.dir || "转写保存在 Meeting\\_录音\\",
        ),
      );
    }

    function apply(ctx) {
      let ready = false;
      try {
        ctx.effect(() =>
          ctx.sidebarRightTabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            title: () => "会议",
            guide: [
              { order: 21, title: () => "会议", description: () => "本地双轨录音 + 实时转写" },
            ],
          }),
        );
        ready = !!ctx.sidebarRightTabs.get(TAB_KIND);
      } catch (error) {
        console.error("[meeting] tab registration failed:", error);
      }
      try {
        ctx.effect(() =>
          ctx.slots.inject("sidebar.right.pane.tab", () =>
            ctx.slots.register({ name: "sidebar.right.pane.tab", key: TAB_ID }, MeetingPane),
          ),
        );
      } catch (error) {
        console.error("[meeting] pane registration failed:", error);
      }

      const open = () => {
        if (ready) {
          try {
            ctx.sidebarRight.openTab(TAB_KIND, { params: {} });
            return;
          } catch (error) {
            console.error("[meeting] openTab failed:", error);
          }
        }
        try {
          ctx.sidebarRight.openTab("guide");
        } catch { /* ignore */ }
      };

      try {
        ctx.slots.inject("sidebar.footer.action", () =>
          ctx.slots.register(
            { name: "sidebar.footer.action", id: "meeting-button", order: 9, label: "会议" },
            ({ wide }) => h("button", {
              type: "button",
              title: "会议录音与实时转写",
              onClick: open,
              style: {
                display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "4px",
                height: "26px", minWidth: wide ? "0" : "26px", padding: wide ? "0 8px" : "0 5px",
                borderRadius: "8px",
                border: "1px solid var(--dsw-alias-border-secondary, rgba(127,127,127,0.28))",
                background: "transparent", color: "inherit", font: "inherit", fontSize: "12px",
                cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0,
              },
            }, wide ? "🎧 会议" : "🎧"),
          ),
        );
      } catch (error) {
        console.error("[meeting] footer registration failed:", error);
      }
    }

    return { apply, inject };
  },
});
