
import json, os, sys, glob, datetime
BASE = "/tmp/verify-this/issue17-recheck"
SESS = os.path.expanduser("~/.pi/agent/sessions")
def P(ts): return datetime.datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()

def sessions_for(sb):
    out = {}
    for f in glob.glob(SESS + "/*/*.jsonl"):
        try:
            with open(f) as fh: h = json.loads(fh.readline())
        except Exception: continue
        if h.get("cwd") != sb: continue
        E = [json.loads(l) for l in open(f) if l.strip()]
        md = next((e["data"] for e in E[:3] if e.get("customType") == "pi-subagents_launch_metadata"), {})
        out[md.get("agent") or "root"] = (f, E)
    return out

def text(m):
    c = m.get("content")
    if isinstance(c, str): return c
    return " ".join(p.get("text", "") for p in (c or []) if p.get("type") == "text")

def analyze(run):
    rd = run if run.startswith("/") else f"{BASE}/runs/{run}"
    sb = rd + "/sandbox"
    S = sessions_for(sb)
    res = {"run": os.path.basename(rd)}
    out = open(rd + "/root-output.txt").read() if os.path.exists(rd + "/root-output.txt") else ""
    res["root_output_tail"] = " / ".join(l for l in out.strip().splitlines()[-3:])[:160]
    rt = S.get("root")
    if rt:
        rep = [e for e in rt[1] if e.get("type") == "custom_message" and e.get("customType") == "subagent_result"]
        res["root_received_report_with_GOT_RESULT"] = any("GOT RESULT: KID-DONE" in str(e.get("content")) for e in rep)
        res["root_received_summary_head"] = (str(rep[-1].get("content"))[:70].replace("\n", " ") if rep else None)
    pp = S.get("probe-parent")
    if pp:
        f, E = pp
        msgs = [e for e in E if e.get("type") == "message" and e["message"].get("role") == "assistant"]
        last = msgs[-1] if msgs else None
        res["parent_last_assistant"] = text(last["message"])[:40].replace("\n", " ") if last else None
        rep = next((e for e in E if e.get("type") == "custom_message" and e.get("customType") == "subagent_result"), None)
        comp = [e for e in E if e.get("type") == "custom" and e.get("customType") == "pi-subagent-completion"]
        if rep:
            res["report_at"] = rep["timestamp"][11:23]
            after = [m for m in msgs if P(m["timestamp"]) > P(rep["timestamp"])]
            res["assistant_msgs_after_report"] = len(after)
            if comp: res["completion_minus_report_s"] = round(P(comp[-1]["timestamp"]) - P(rep["timestamp"]), 3)
        st = f + ".state"
        if os.path.exists(st):
            s = json.load(open(st)); res["parent_state"] = s.get("state"); res["parent_turns"] = s.get("turns")
    obs = rd + "/obs.jsonl"
    if os.path.exists(obs):
        L = [json.loads(l) for l in open(obs) if l.strip()]
        par = [x for x in L if x["who"] == "probe-parent"]
        root = [x for x in L if x["who"] == "root"]
        # parent events after its 2nd turn_end
        evs = []
        for x in par:
            if x["ev"] in ("turn_start", "turn_end", "agent_end", "agent_before_settle", "agent_settled", "session_shutdown", "signal", "exit", "child_exit") or (x["ev"] in ("message_start", "message_end") and x.get("role") in ("custom", "assistant") and x.get("customType") != "subagent_roster"):
                d = {k: v for k, v in x.items() if k not in ("t", "pid", "who", "ev", "stack", "calls")}
                if x["ev"] == "child_exit" and "pi" not in str(x.get("spawnargs", "")): continue
                evs.append(f'{x["t"][11:23]} {x["ev"]} {json.dumps(d)[:150]}')
        res["parent_events"] = evs
        kills = [x for x in root if x["ev"] in ("process.kill", "ChildProcess.kill")]
        res["root_kills"] = [f'{x["t"][11:23]} {x["ev"]} target={x["target"]} sig={x["signal"]} reaper={x["reaper"]} suppressed={x["suppressed"]} :: ' + " | ".join(s for s in x["stack"][:6]) [:400] for x in kills]
    return res

for r in sys.argv[1:]:
    res = analyze(r)
    print("=" * 100)
    for k, v in res.items():
        if isinstance(v, list):
            print(f"{k}:")
            for i in v: print("    ", i)
        else:
            print(f"{k}: {v}")
