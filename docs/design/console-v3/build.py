"""Throwaway generator for the console mockups. Run: python3 build.py"""
from pathlib import Path

HERE = Path(__file__).parent

ICONS = {
    "inbox": '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
    "cpu": '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2"/>',
    "book": '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>',
    "shield": '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    "plug": '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
    "search": '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    "refresh": '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
    "down": '<path d="m6 9 6 6 6-6"/>',
    "right": '<path d="m9 18 6-6-6-6"/>',
    "msg": '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    "bulb": '<path d="M9 18h6"/><path d="M10 22h4"/><path d="M15.09 14c.18-.98.65-1.74 1.41-2.5A4.65 4.65 0 0 0 18 8 6 6 0 0 0 6 8c0 1 .23 2.23 1.5 3.5A4.61 4.61 0 0 1 8.91 14"/>',
    "wrench": '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
    "send": '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
    "layout": '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/>',
    "ext": '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
    "term": '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>',
    "server": '<rect x="2" y="3" width="20" height="8" rx="2"/><rect x="2" y="13" width="20" height="8" rx="2"/><path d="M6 7h.01M6 17h.01"/>',
    "file": '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
    "eye": '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    "x": '<path d="M18 6 6 18M6 6l12 12"/>',
    "check": '<path d="M20 6 9 17l-5-5"/>',
}


def ic(name, cls=""):
    c = f' class="{cls}"' if cls else ""
    return f'<svg{c} viewBox="0 0 24 24">{ICONS[name]}</svg>'


NAV = [("inbox", "工单"), ("cpu", "模型"), ("book", "技能"), ("shield", "规则"), ("plug", "工具")]


def shell(title, active, main, extra_css=""):
    nav = "".join(
        f'<a class="{"on" if label == active else ""}">{ic(icon)}{label}</a>' for icon, label in NAV
    )
    return f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>{title}</title>
<link rel="stylesheet" href="mock.css"><link rel="stylesheet" href="pages.css"><style>{extra_css}</style></head>
<body><div class="app">
<aside class="side">
  <div class="brand"><span class="brand-mark">Z</span>Zendesk Agent</div>
  <div class="state"><span class="dot" style="background:var(--green)"></span>运行中{ic("down", "caret")}</div>
  <nav class="nav">{nav}</nav>
  <div class="me"><span class="avatar">A</span>admin</div>
</aside>
{main}
</div></body></html>"""


def page_head(title, desc, right=""):
    return f'<div class="ph"><div><h1>{title}</h1><p>{desc}</p></div><div class="ph-r">{right}</div></div>'


SAVE_IDLE = '<button class="btn primary" disabled>保存</button>'
SAVE_DIRTY = '<span class="dirty">有修改未保存</span><button class="btn primary">保存</button>'

# ---------- tickets: overview node selected ----------
TICKET_LIST = """
<section class="list">
  <div class="list-top">
    <div class="row"><div class="input">{search}搜索工单号、邮箱、内容</div><button class="btn icon">{refresh}</button></div>
    <div class="row"><span class="select">状态 <b>全部</b>{down}</span><span class="select">时间 <b>最近 7 天</b>{down}</span></div>
  </div>
  <div class="rows">
    <div class="r"><div class="l1"><span class="no">#4391</span><span class="st run"><span class="dot"></span>处理中</span><span class="time">10:12</span></div><div class="l2">Our knowledge base indexing has been stuck at 0% since this morning</div></div>
    <div class="r on"><div class="l1"><span class="no">#3726</span><span class="st ok"><span class="dot"></span>已完成</span><span class="time">10:00</span></div><div class="l2">Why is my workflow returning 500 internal server error when calling our webhook node?</div></div>
    <div class="r"><div class="l1"><span class="no">#4217</span><span class="st ok"><span class="dot"></span>已完成</span><span class="time">09:42</span></div><div class="l2">We upgraded to Professional plan 2 hours ago but still see the sandbox quota</div><div class="l3" style="color:var(--amber)">客户已等待 9 分钟</div></div>
    <div class="r"><div class="l1"><span class="no">#4308</span><span class="st idle"><span class="dot"></span>已取消</span><span class="time">09:15</span></div><div class="l2">Please transfer to human agent immediately regarding our invoice</div><div class="l3">客户要求转人工</div></div>
    <div class="r"><div class="l1"><span class="no">#4175</span><span class="st fail"><span class="dot"></span>失败</span><span class="time">08:51</span></div><div class="l2">Our API key suddenly returns 401 for every request after rotation</div></div>
    <div class="r"><div class="l1"><span class="no">#4130</span><span class="st idle"><span class="dot"></span>等待客户回复</span><span class="time">昨天</span></div><div class="l2">Can I connect a self-hosted Ollama model to Dify Cloud?</div></div>
    <div class="r"><div class="l1"><span class="no">#4102</span><span class="st ok"><span class="dot"></span>已完成</span><span class="time">昨天</span></div><div class="l2">How do I export my app as a DSL file and import it into another workspace?</div></div>
    <div class="r"><div class="l1"><span class="no">#4088</span><span class="st idle"><span class="dot"></span>人工接管</span><span class="time">昨天</span></div><div class="l2">Refund request for duplicated annual subscription charge</div></div>
  </div>
</section>""".format(search=ic("search"), refresh=ic("refresh"), down=ic("down"))


def tool_node(name, secs, on=False):
    return f'<div class="tn l1{" on" if on else ""}">{ic("wrench")}<span class="lbl tool">{name}</span><span class="meta">{secs}<span class="dot ok"></span></span></div>'


def ticket_tree(selected):
    def node(icon, label, meta="", key=""):
        on = " on" if key == selected else ""
        return f'<div class="tn{on}">{ic(icon)}<span class="lbl">{label}</span><span class="meta">{meta}</span></div>'

    def grp(n, cnt, secs):
        return f'<div class="tn grp">{ic("down", "chev")}<span class="lbl">第 {n} 轮 <span class="cnt">· {cnt}</span></span><span class="meta">{secs}</span></div>'

    think = f'<div class="tn l1">{ic("bulb")}<span class="lbl">思考</span></div>'
    return (
        '<div class="tree">'
        + node("layout", "概览", "25.0s", "overview")
        + node("msg", "客户提问")
        + grp(1, "2 个工具", "8.2s") + think + tool_node("signoz_search_logs", "1.8s", selected == "tool")
        + tool_node("execute_action", "0.4s")
        + grp(2, "1 个工具", "4.6s") + think + tool_node("search_actions", "0.9s")
        + grp(3, "没有调用工具", "6.3s") + think
        + '<div style="height:4px"></div>'
        + node("send", "答复", '<span class="st ok"><span class="dot"></span>已发给客户</span>')
        + node("term", "原始日志")
        + "</div>"
    )


TICKET_HEAD = f"""<div class="head">
    <span class="t">#3726</span><span class="st ok"><span class="dot"></span>已完成</span>
    <span class="m"><span>customer@acme.com</span><span>12-04 10:00</span><span>用时 25 秒</span><span>3 轮 · 3 次工具</span></span>
    <div class="acts"><button class="btn ghost">在 Zendesk 查看{ic("ext")}</button><span class="sep"></span>
      <button class="btn" disabled>重新处理</button><button class="btn" disabled>跳过</button><button class="btn danger">转人工</button></div>
  </div>"""

OVERVIEW = f"""<div class="detail">
  <div class="dt-head"><div class="dt-title">{ic("layout")}概览</div>
    <div class="dt-sub"><span class="st ok"><span class="dot"></span>已完成</span>·<span>3 轮</span>·<span>3 次工具</span>·<span>用时 25 秒</span></div></div>
  <div class="dt-body">
    <div class="sec"><div class="sec-h">客户提问</div>
      <div class="quote">Why is my workflow returning 500 internal server error when calling our webhook node? It started this morning and affects all runs.</div></div>
    <div class="sec"><div class="sec-h"><span>答复 <span class="st ok" style="margin-left:6px"><span class="dot"></span>已发给客户</span></span><span class="act"><span>复制</span></span></div>
      <div class="reply">Hello,

We checked the server telemetry for your workflow run. The 500 error was caused by an upstream timeout from the HTTP request node (http_request_2): your webhook endpoint did not respond within 30 seconds.

Please increase the node timeout, or make sure the endpoint responds within 30 seconds. Let us know if the error continues after that.</div>
      <div class="note">通过 Zendesk 网页发送，用时 1.2 秒</div></div>
    <div class="sec"><div class="sec-h">详细信息</div>
      <dl class="kv"><dt>客户邮箱</dt><dd>customer@acme.com</dd><dt>开始时间</dt><dd>12-04 10:00:03</dd><dt>结束原因</dt><dd class="muted">—</dd>
      <dt>模型</dt><dd>gpt-5.2 · 推理深度 中</dd><dt>任务编号</dt><dd class="mono">job_7c1e0a4b</dd><dt>投递编号</dt><dd class="mono">dlv_51b9e2</dd></dl></div>
  </div></div>"""

tickets = shell("工单 · 概览", "工单", f"""{TICKET_LIST}
<main class="main">{TICKET_HEAD}
  <div class="split"><div class="treecol">{ticket_tree("overview")}</div>{OVERVIEW}</div>
</main>""")

# ---------- model ----------
model = shell("模型", "模型", f"""<main class="main page">
{page_head("模型", "Agent 回答工单时使用的模型。", SAVE_IDLE)}
<div class="form">
  <h2>模型服务</h2>
  <div class="field"><label>接口类型</label><div class="fi sel">OpenAI 兼容接口{ic("down")}</div></div>
  <div class="field"><label>接口地址</label><div class="fi">https://api.openai.com/v1</div></div>
  <div class="field"><label>模型名称</label><div class="fi">gpt-5.2</div></div>
  <div class="field"><label>API Key</label><div class="fi hint">已保存 sk-••••3f9a，留空表示沿用<span class="fi-r">{ic("eye")}</span></div></div>
  <div class="field-row"><button class="btn">测试连接</button><span class="st ok"><span class="dot"></span>连接正常，用时 820 毫秒</span></div>
  <div class="divider"></div>
  <h2>推理深度</h2>
  <p class="help">按这个模型实际支持的档位显示。换了接口地址或模型后需要重新检测。</p>
  <div class="seg"><span>关闭</span><span>低</span><span class="on">中</span><span>高</span><span>极高</span></div>
  <div class="field-row"><button class="btn ghost" style="padding-left:0">{ic("refresh")}重新检测可选档位</button></div>
</div>
</main>""")

# ---------- skills ----------
SKILLS = [
    ("core-casework", "Core casework investigation standards and evidence rules", False),
    ("dify-saas-support", "Investigate Dify Cloud Zendesk tickets using read-only evidence", True),
    ("app-run-investigation", "Correlate persisted runs, traces and logs for app failures", False),
    ("dify-db-investigation", "Read-only database route for workspace, billing, plugin records", False),
    ("openconnector-routing", "Route investigations through OpenConnector live actions", False),
]
skill_rows = "".join(
    f'<div class="sk{" on" if on else ""}"><div class="sk-n">{ic("file")}<span>{n}</span>{"<span class=dotm></span>" if on else ""}</div><div class="sk-d">{d}</div></div>'
    for n, d, on in SKILLS
)
SKILL_TEXT = (HERE / "skill_sample.md").read_text() if (HERE / "skill_sample.md").exists() else ""
skill_lines = "".join(
    f'<div class="ln"><span class="no">{i}</span><span class="tx">{line.replace("&", "&amp;").replace("<", "&lt;") or "&nbsp;"}</span></div>'
    for i, line in enumerate(SKILL_TEXT.splitlines()[:30], 1)
)
skills = shell("技能", "技能", f"""<main class="main page">
{page_head("技能", "Agent 处理工单时读取的说明文件。", SAVE_DIRTY)}
<div class="split bordered">
  <div class="sklist">{skill_rows}</div>
  <div class="editor"><div class="ed-h"><span class="mono">dify-saas-support / SKILL.md</span><span class="muted">186 行</span></div><div class="ed-b">{skill_lines}</div></div>
</div>
</main>""")

# ---------- rules ----------
rules = shell("规则", "规则", f"""<main class="main page">
{page_head("规则", "决定哪些工单交给 Agent，以及什么时候转给人工。", SAVE_IDLE)}
<div class="form">
  <h2>哪些工单交给 Agent</h2>
  <p class="help">同时满足下面三项的工单才会交给 Agent。</p>
  <div class="field"><label>工单标签</label><div class="fi">dify_saas</div></div>
  <div class="field"><label>Zendesk 组 ID</label><div class="fi">36017482915737</div></div>
  <div class="field"><label>工单状态</label><div class="checks"><span class="cb on">{ic("check")}</span>new<span class="cb on" style="margin-left:18px">{ic("check")}</span>open</div></div>
  <div class="divider"></div>
  <h2>什么时候转人工</h2>
  <p class="help">客户消息里出现这些词时转给人工。系统内置的关键词始终生效，不在这里显示。</p>
  <div class="field"><label>转人工关键词</label><div class="fi chips"><span class="chip">人工{ic("x")}</span><span class="chip">真人{ic("x")}</span><span class="chip">人工客服{ic("x")}</span><span class="chip">live agent{ic("x")}</span><span class="chip">talk to a human{ic("x")}</span><span class="hint">输入后按回车添加</span></div></div>
</div>
</main>""")

# ---------- tools ----------
def svc(name, ms, tools, sel=None):
    rows = "".join(
        f'<div class="tn l1{" on" if t == sel else ""}">{ic("wrench")}<span class="lbl tool">{t}</span></div>' for t in tools
    )
    return f'<div class="tn grp">{ic("down", "chev")}{ic("server")}<span class="lbl">{name}</span><span class="meta"><span class="st ok"><span class="dot"></span>在线 · {ms}</span></span></div>{rows}'


tools = shell("工具", "工具", f"""<main class="main page">
{page_head("工具", "Agent 能调用的服务和工具。只读，配置在部署环境里。", f'<span class="st ok"><span class="dot"></span>2 个服务全部在线</span><button class="btn">{ic("refresh")}重新检测</button>')}
<div class="split bordered">
  <div class="treecol"><div class="tree">
    {svc("openconnector", "45 毫秒", ["list_connections", "search_actions", "get_action_guide", "execute_action"], "search_actions")}
    <div style="height:6px"></div>
    {svc("zendesk-browser-relay", "68 毫秒", ["send_zendesk_native_message"])}
  </div></div>
  <div class="detail">
    <div class="dt-head"><div class="dt-title">{ic("wrench")}<span class="mono">search_actions</span></div>
      <div class="dt-sub"><span>openconnector</span>·<span>查询数据</span></div></div>
    <div class="dt-body">
      <div class="sec"><div class="sec-h">说明</div><p>Search actions by a focused query, optionally within one service. Returns compact descriptions and availability.</p></div>
      <div class="sec"><div class="sec-h">输入参数</div>
        <table class="grid"><tr><th style="width:120px">参数</th><th style="width:80px">类型</th><th style="width:60px">必填</th><th>说明</th></tr>
        <tr><td class="mono">query</td><td>string</td><td>是</td><td>Search text describing the action you need.</td></tr>
        <tr><td class="mono">service</td><td>string</td><td>否</td><td>Optional provider service id such as github.</td></tr>
        <tr><td class="mono">limit</td><td>integer</td><td>否</td><td>Maximum number of actions to return (1-20).</td></tr></table></div>
      <div class="sec"><div class="sec-h">服务</div><dl class="kv"><dt>服务地址</dt><dd class="mono">https://openconnector.smlershou.top/mcp</dd><dt>类型</dt><dd>查询数据</dd></dl></div>
    </div>
  </div>
</div>
</main>""")

for name, html in {"p1-tickets-overview": tickets, "p2-model": model, "p3-skills": skills, "p4-rules": rules, "p5-tools": tools}.items():
    (HERE / f"{name}.html").write_text(html)
print("ok")
