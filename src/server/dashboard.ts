import type { WorkflowRunRow } from "../store/sqlite-store.js";

export const FALLBACK_BANNER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 180" width="1200" height="180">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="50%" stop-color="#1e293b"/>
      <stop offset="100%" stop-color="#0c4a6e"/>
    </linearGradient>
    <radialGradient id="glow" cx="80%" cy="30%" r="50%">
      <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="#38bdf8" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1200" height="180" fill="url(#bg)"/>
  <rect width="1200" height="180" fill="url(#glow)"/>
  <g fill="none" stroke="#38bdf8" stroke-opacity="0.16" stroke-width="1">
    <path d="M0 140 Q 300 80 600 130 T 1200 110"/>
    <path d="M0 160 Q 400 110 800 150 T 1200 135"/>
  </g>
  <text x="48" y="88" font-family="system-ui,-apple-system,sans-serif" font-size="38" font-weight="800" fill="#f8fafc" letter-spacing="1">SUPER AGENT WORKBENCH</text>
  <text x="48" y="126" font-family="system-ui,-apple-system,sans-serif" font-size="16" fill="#94a3b8">Multi-Agent Research &amp; SARA Delivery Control Plane · 6-Bot Feishu Collaboration</text>
</svg>`;

export const FALLBACK_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#0f172a"/>
  <path d="M16 42 L32 16 L48 42 Z" fill="none" stroke="#38bdf8" stroke-width="5" stroke-linejoin="round"/>
  <circle cx="32" cy="36" r="5" fill="#f8fafc"/>
</svg>`;

export interface DashboardProjectDTO {
  runId: string;
  projectName: string;
  kind: string;
  status: string;
  phase: string;
  startDate: string;
  startTime: string;
  previewUrl: string | null;
  researchDocUrl: string | null;
  specDocUrl: string | null;
  acceptanceDocUrl: string | null;
  threadALink: string | null;
  workerGroupLink: string | null;
  branchName: string | null;
  progressNodes: Array<{
    label: string;
    state: "done" | "active" | "pending" | "failed";
  }>;
  canAccept: boolean;
}

export function mapRunToDashboardDTO(run: WorkflowRunRow): DashboardProjectDTO {
  const dt = new Date(run.created_at);
  const pad = (n: number) => String(n).padStart(2, "0");
  const startDate = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  const startTime = `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;

  const workerGroupLink = run.worker_chat_id
    ? `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(run.worker_chat_id)}`
    : null;
  const threadALink = run.thread_a_chat_id
    ? `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(run.thread_a_chat_id)}`
    : null;

  return {
    runId: run.run_id,
    projectName: run.project_name,
    kind: run.kind,
    status: run.status,
    phase: run.phase,
    startDate,
    startTime,
    previewUrl: run.preview_url,
    researchDocUrl: run.research_doc_url,
    specDocUrl: run.spec_doc_url,
    acceptanceDocUrl: run.acceptance_doc_url,
    threadALink,
    workerGroupLink,
    branchName: run.branch_name,
    progressNodes: computeFourStageNodes(run.status),
    canAccept: run.status === "调研待验收" || run.status === "研发待验收",
  };
}

function computeFourStageNodes(
  status: string,
): Array<{ label: string; state: "done" | "active" | "pending" | "failed" }> {
  const nodes: Array<{ label: string; state: "done" | "active" | "pending" | "failed" }> = [
    { label: "方案调研", state: "pending" },
    { label: "调研验收", state: "pending" },
    { label: "研发实施", state: "pending" },
    { label: "研发验收", state: "pending" },
  ];

  switch (status) {
    case "等待澄清":
    case "调研中":
      nodes[0].state = "active";
      break;
    case "调研待验收":
      nodes[0].state = "done";
      nodes[1].state = "active";
      break;
    case "调研成功":
      nodes[0].state = "done";
      nodes[1].state = "done";
      break;
    case "调研失败":
      nodes[0].state = "failed";
      break;
    case "研发中":
      nodes[0].state = "done";
      nodes[1].state = "done";
      nodes[2].state = "active";
      break;
    case "研发待验收":
      nodes[0].state = "done";
      nodes[1].state = "done";
      nodes[2].state = "done";
      nodes[3].state = "active";
      break;
    case "研发成功":
      nodes[0].state = "done";
      nodes[1].state = "done";
      nodes[2].state = "done";
      nodes[3].state = "done";
      break;
    case "研发失败":
      nodes[0].state = "done";
      nodes[1].state = "done";
      nodes[2].state = "failed";
      break;
  }
  return nodes;
}

export function renderDashboardHtml(basePath: string): string {
  const bp = basePath === "/" ? "" : basePath.replace(/\/+$/, "");
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Super Agent 项目看板与人工验收闸门</title>
  <link rel="icon" href="${bp}/assets/favicon.png" />
  <style>
    :root {
      --bg: #f1f5f9; --card: #ffffff; --ink: #0f172a; --muted: #64748b;
      --border: #e2e8f0; --primary: #0284c7; --ok: #16a34a; --warn: #d97706; --err: #dc2626;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--ink); }
    .banner { width: 100%; max-height: 180px; overflow: hidden; background: #0f172a; display: block; }
    .banner img { width: 100%; height: 160px; object-fit: cover; display: block; }
    .container { max-width: 1440px; margin: 20px auto; padding: 0 20px 40px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; background: var(--card); padding: 14px 18px; border-radius: 12px; border: 1px solid var(--border); margin-bottom: 16px; }
    .toolbar input, .toolbar select, .toolbar button { padding: 8px 12px; border-radius: 8px; border: 1px solid #cbd5e1; font-size: 14px; }
    .toolbar button { background: var(--primary); color: #fff; border: none; cursor: pointer; font-weight: 600; }
    .toolbar button.secondary { background: #fff; color: var(--ink); border: 1px solid #cbd5e1; }
    .stats { margin-left: auto; font-size: 13px; color: var(--muted); }
    .table-wrap { background: var(--card); border-radius: 12px; border: 1px solid var(--border); overflow-x: auto; box-shadow: 0 1px 3px rgba(15,23,42,0.05); }
    table { width: 100%; border-collapse: collapse; min-width: 1120px; }
    th, td { padding: 14px 14px; text-align: left; border-bottom: 1px solid var(--border); vertical-align: middle; font-size: 14px; }
    th { background: #f8fafc; color: #334155; font-weight: 700; font-size: 13px; white-space: nowrap; }
    .proj-title { font-weight: 700; font-size: 15px; color: var(--ink); margin-bottom: 6px; }
    .run-chip { display: inline-flex; align-items: center; gap: 4px; font-family: ui-monospace, monospace; font-size: 12px; background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 6px; padding: 2px 7px; cursor: pointer; color: #334155; margin-right: 6px; }
    .run-chip:hover { background: #e2e8f0; }
    .links { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .pill-link { display: inline-flex; align-items: center; gap: 3px; font-size: 12px; padding: 3px 8px; border-radius: 999px; background: #eff6ff; color: #1d4ed8; text-decoration: none; border: 1px solid #bfdbfe; }
    .pill-link.preview { background: #ecfdf5; color: #047857; border-color: #a7f3d0; }
    .pill-link:hover { filter: brightness(0.95); }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; white-space: nowrap; }
    .st-等待澄清 { background: #fef3c7; color: #92400e; }
    .st-调研中, .st-研发中 { background: #dbeafe; color: #1e40af; }
    .st-调研待验收, .st-研发待验收 { background: #ffedd5; color: #9a3412; }
    .st-调研成功, .st-研发成功 { background: #dcfce7; color: #166534; }
    .st-调研失败, .st-研发失败 { background: #fee2e2; color: #991b1b; }
    .actions { display: flex; flex-wrap: wrap; gap: 6px; }
    .btn { padding: 5px 10px; border-radius: 6px; font-size: 12px; font-weight: 600; cursor: pointer; border: 1px solid transparent; }
    .btn-approve { background: #16a34a; color: #fff; }
    .btn-rework { background: #f59e0b; color: #fff; }
    .btn-fail { background: #fff; color: #dc2626; border-color: #fca5a5; }
    .btn:disabled { opacity: 0.4; cursor: not-allowed; }
    .stepper { display: flex; align-items: center; gap: 4px; }
    .step { display: flex; align-items: center; gap: 4px; font-size: 12px; color: var(--muted); white-space: nowrap; }
    .dot { width: 10px; height: 10px; border-radius: 50%; background: #cbd5e1; display: inline-block; }
    .step.done .dot { background: var(--ok); }
    .step.done { color: #166534; font-weight: 600; }
    .step.active .dot { background: var(--primary); box-shadow: 0 0 0 3px rgba(2,132,199,0.2); }
    .step.active { color: #0369a1; font-weight: 700; }
    .step.failed .dot { background: var(--err); }
    .step.failed { color: var(--err); font-weight: 700; }
    .arrow { color: #cbd5e1; font-size: 11px; }
    .empty { padding: 48px; text-align: center; color: var(--muted); }
  </style>
</head>
<body>
  <div class="banner">
    <img src="${bp}/assets/banner.png" alt="Super Agent Banner" />
  </div>
  <div class="container">
    <div class="toolbar">
      <input id="f-date" type="date" title="按启动日期筛选" />
      <input id="f-q" type="search" placeholder="搜索项目名称 / SA编号 / 需求关键词..." style="min-width:260px;" />
      <select id="f-status">
        <option value="">全部状态（9 态）</option>
        <option value="等待澄清">等待澄清</option>
        <option value="调研中">调研中</option>
        <option value="调研待验收">调研待验收</option>
        <option value="调研成功">调研成功</option>
        <option value="调研失败">调研失败</option>
        <option value="研发中">研发中</option>
        <option value="研发待验收">研发待验收</option>
        <option value="研发成功">研发成功</option>
        <option value="研发失败">研发失败</option>
      </select>
      <button id="btn-refresh">刷新</button>
      <button id="btn-reset" class="secondary">重置</button>
      <div class="stats" id="stats">加载中...</div>
    </div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>项目名称与飞书直达</th>
            <th>启动日期</th>
            <th>启动时间</th>
            <th>当前状态</th>
            <th>验收操作</th>
            <th>流程进度（调研 → 研发）</th>
          </tr>
        </thead>
        <tbody id="tbody">
          <tr><td colspan="6" class="empty">正在加载项目列表...</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <script>
    const BASE = ${JSON.stringify(bp)};
    const elDate = document.getElementById('f-date');
    const elQ = document.getElementById('f-q');
    const elStatus = document.getElementById('f-status');
    const elBody = document.getElementById('tbody');
    const elStats = document.getElementById('stats');

    function initFromUrl() {
      const p = new URLSearchParams(location.search);
      elDate.value = p.get('date') || '';
      elQ.value = p.get('q') || '';
      elStatus.value = p.get('status') || '';
    }

    function syncUrl() {
      const p = new URLSearchParams();
      if (elDate.value) p.set('date', elDate.value);
      if (elQ.value.trim()) p.set('q', elQ.value.trim());
      if (elStatus.value) p.set('status', elStatus.value);
      const qs = p.toString();
      history.replaceState(null, '', location.pathname + (qs ? '?' + qs : ''));
    }

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    async function copyRunId(id) {
      try { await navigator.clipboard.writeText(id); alert('已复制编号: ' + id); } catch {}
    }
    window.copyRunId = copyRunId;

    async function decide(runId, decision) {
      let feedback = '';
      if (decision === 'rework') {
        feedback = prompt('请输入继续修改 / 打回返工意见：') || '';
        if (!feedback.trim()) return;
      } else if (decision === 'fail') {
        if (!confirm('确认将任务 ' + runId + ' 标记为失败？')) return;
      }
      const res = await fetch(BASE + '/api/dashboard/projects/' + encodeURIComponent(runId) + '/decision', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision, feedback })
      });
      if (!res.ok) {
        alert('操作失败: HTTP ' + res.status);
      }
      await loadProjects();
    }
    window.decide = decide;

    async function loadProjects() {
      syncUrl();
      const p = new URLSearchParams();
      if (elDate.value) p.set('date', elDate.value);
      if (elQ.value.trim()) p.set('q', elQ.value.trim());
      if (elStatus.value) p.set('status', elStatus.value);

      const res = await fetch(BASE + '/api/dashboard/projects' + (p.toString() ? '?' + p.toString() : ''));
      const data = await res.json();
      const items = data.projects || [];
      elStats.textContent = '共 ' + items.length + ' 个项目 · RSS ' + (data.memoryRssMb || '-') + ' MB';

      if (items.length === 0) {
        elBody.innerHTML = '<tr><td colspan="6" class="empty">暂无符合条件的项目</td></tr>';
        return;
      }

      elBody.innerHTML = items.map(item => {
        const links = [];
        if (item.previewUrl) links.push('<a class="pill-link preview" target="_blank" href="' + esc(item.previewUrl) + '">🚀 体验环境</a>');
        if (item.researchDocUrl) links.push('<a class="pill-link" target="_blank" href="' + esc(item.researchDocUrl) + '">📄 方案文档</a>');
        if (item.specDocUrl) links.push('<a class="pill-link" target="_blank" href="' + esc(item.specDocUrl) + '">📄 Spec文档</a>');
        if (item.acceptanceDocUrl) links.push('<a class="pill-link" target="_blank" href="' + esc(item.acceptanceDocUrl) + '">📄 验收文档</a>');
        if (item.threadALink) links.push('<a class="pill-link" target="_blank" href="' + esc(item.threadALink) + '">💬 追问先知</a>');
        if (item.workerGroupLink) links.push('<a class="pill-link" target="_blank" href="' + esc(item.workerGroupLink) + '">👥 进飞书群</a>');

        const disabled = item.canAccept ? '' : 'disabled';
        const steps = (item.progressNodes || []).map((n, idx) =>
          (idx > 0 ? '<span class="arrow">→</span>' : '') +
          '<span class="step ' + esc(n.state) + '"><span class="dot"></span>' + esc(n.label) + '</span>'
        ).join('');

        return '<tr>' +
          '<td><div class="proj-title">' + esc(item.projectName) + '</div>' +
            '<div><span class="run-chip" onclick="copyRunId(\\'' + esc(item.runId) + '\\')" title="点击复制">' + esc(item.runId) + ' 📋</span></div>' +
            '<div class="links">' + links.join('') + '</div></td>' +
          '<td>' + esc(item.startDate) + '</td>' +
          '<td>' + esc(item.startTime) + '</td>' +
          '<td><span class="badge st-' + esc(item.status) + '">' + esc(item.status) + '</span></td>' +
          '<td><div class="actions">' +
            '<button class="btn btn-approve" ' + disabled + ' onclick="decide(\\'' + esc(item.runId) + '\\',\\'approve\\')">验收通过</button>' +
            '<button class="btn btn-rework" ' + disabled + ' onclick="decide(\\'' + esc(item.runId) + '\\',\\'rework\\')">继续修改·打回返工</button>' +
            '<button class="btn btn-fail" ' + disabled + ' onclick="decide(\\'' + esc(item.runId) + '\\',\\'fail\\')">标记失败</button>' +
          '</div></td>' +
          '<td><div class="stepper">' + steps + '</div></td>' +
        '</tr>';
      }).join('');
    }

    elDate.addEventListener('change', loadProjects);
    elStatus.addEventListener('change', loadProjects);
    elQ.addEventListener('keydown', e => { if (e.key === 'Enter') loadProjects(); });
    document.getElementById('btn-refresh').addEventListener('click', loadProjects);
    document.getElementById('btn-reset').addEventListener('click', () => {
      elDate.value = ''; elQ.value = ''; elStatus.value = '';
      loadProjects();
    });

    initFromUrl();
    loadProjects();
    setInterval(loadProjects, 15000);
  </script>
</body>
</html>`;
}
