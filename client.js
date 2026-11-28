window.__ModuleLoader__.load({
  id: 'dsh-asset-migration',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useMemo, useCallback, useContext, createContext } = React;

    const NS = 'assetMigration';
    const PANEL_ID = 'asset-migration';
    const CHUNK = 256 * 1024;
    const B64_STEP = 3 * 16384; // divisible by 3 so btoa() parts concatenate safely

    const zh = {
      panel: '资产迁移', title: '资产迁移', subtitle: '在这台设备导出可移植资产，或在新设备导入备份。备份不加密，请仅在可信设备之间传输。',
      'tab.export': '导出备份', 'tab.import': '导入备份',
      'export.loading': '正在盘点本设备资产…', 'export.retry': '重试', 'export.loadError': '盘点失败：',
      'export.title': '选择要导出的资产', 'export.desc': '按类别勾选，或展开某类别后只勾选部分条目。',
      'export.all': '全选', 'export.none': '清空', 'export.run': '导出并下载备份',
      'export.busy': '正在读取资产…', 'export.empty': '请至少选择一项资产', 'export.done': '已开始下载：{name}',
      'export.selected': '已选 {n} 项 · 约 {size}', 'export.expand': '展开条目', 'export.collapse': '收起条目',
      'export.unavailable': '当前无可迁移条目', 'export.warn': '备份提示：',
      'export.badChunk': '读取备份时收到无效的片段位置', 'export.sizeMismatch': '下载大小与备份声明不一致',
      'export.handoff': '备份文件已生成并保存到下载目录。请把它复制到新设备，再切换到「导入备份」完成导入。',
      'export.toImport': '切换到导入备份',
      'import.title': '从备份导入', 'import.desc': '选择备份文件，先预检差异，再决定每一项冲突如何处理。',
      'import.pick': '选择备份文件（.dshpack）', 'import.selected': '已选择：{name}（{size}）',
      'import.max': '文件必须在 1 字节至 {max} 之间', 'import.upload': '上传并预检',
      'import.uploading': '正在上传…', 'import.progress': '上传进度 {n}%', 'import.cancel': '取消并放弃本次操作',
      'import.bulkLocal': '冲突项全部保留本地', 'import.bulkIncoming': '冲突项全部使用备份',
      'import.disabledReason': '尚不能确认导入：',
      'import.previewTitle': '预检结果', 'import.source': '备份来源：{profile} · {platform} · {created}',
      'import.new': '新增 {n}', 'import.same': '相同 {n}', 'import.conflict': '冲突 {n}', 'import.blocked': '受阻 {n}',
      'import.conflicts': "冲突项", 'import.noConflicts': '没有冲突项，可以直接导入。',
      'import.keepLocal': '保留本地', 'import.useIncoming': '使用备份', 'import.needChoices': '还有 {n} 项冲突未做选择',
      'import.trust': '我确认此备份来自可信设备', 'import.trustHint': '备份可能包含私人内容或曾手动录入的密钥。',
      'import.allowPlugins': '允许修改已安装插件', 'import.pluginsHint': '插件变更可能触发 npm 安装或版本变化；不勾选则跳过。',
      'import.apply': '确认导入', 'import.applying': '正在导入…', 'import.needTrust': '请先确认备份来源可信',
      'import.resultTitle': '导入完成', 'import.applied': '已应用 {n} 项', 'import.skipped': '跳过 {n} 项',
      'import.restart': '建议重启 DSH 后使用导入的资产。', 'import.rollback': '旧文件已备份，回滚编号：{id}',
      'import.again': '开始新的导入',
      'generic.error': '操作失败',
      "import.schedules": "自动化任务",
      "import.scheduleHint": "所有新导入的任务都会暂停。请核对时区、工作区、会话和预设，再在「自动化」中手动启用；启用新机任务前建议暂停旧机同一任务。",
      "import.scheduleStatus.new": "将以暂停状态导入",
      "import.scheduleStatus.same": "已存在，不覆盖",
      "import.scheduleStatus.blocked": "无法导入",
      "import.scheduleTarget.new": "每次新建会话",
      "import.scheduleTarget.new_once": "固定使用一个新会话",
      "import.scheduleTarget.session": "关联已有会话",
      "import.pausedSchedules": "已导入并暂停 {n} 个自动化任务。",
      "import.workspaces": "工作区（可选）",
      "import.workspacesHint": "请填写本机已存在的绝对路径，再更新预检。恢复工作区登记时，即使路径相同也要填；只迁移会话且路径未改可留空。不会复制项目目录或改写历史链接。",
       "import.registry": "工作区侧栏登记",
       "import.registry.new": "将新增",
       "import.registry.same": "已登记，保留本机名称",
       "import.registry.blocked": "未登记",
       "import.dependencies": "新设备使用依赖",
       "import.dependenciesHint": "仅检查本机登记状态，不复制命令、接口配置或凭据，不探测远程服务。",
       "import.dep.present": "已登记",
       "import.dep.registered": "供应商已注册，仍需核对登录和模型可用性",
       "import.dep.missing": "本机未找到",
       "import.dep.check": "存在，需检查",
       "import.dep.unknown": "无法确认",
       "import.dep.modelMissing": "供应商未注册；若导入插件后仍缺失，则保留本机模型",
       "import.instructions": "工作区指导文件",
       "import.instructionsHint": "只保存待审阅的 .review.txt 副本，不覆盖项目文件，也不作为代理指令加载。",
      "import.recheck": "更新预检",
      "import.relocated": "已重定位 {n} 项；保留原目录 {f} 项。",
      "import.keepDefault": "未选择的冲突默认保留本机。",
      "import.memory": "Hindsight 记忆重连指引",
    };
    const en = {
      panel: 'Asset migration', title: 'Asset migration', subtitle: 'Export portable assets here, or import a backup on a new device. Backups are not encrypted — transfer only between trusted devices.',
      'tab.export': 'Export', 'tab.import': 'Import',
      'export.loading': 'Scanning this device…', 'export.retry': 'Retry', 'export.loadError': 'Scan failed: ',
      'export.title': 'Choose assets to export', 'export.desc': 'Check whole categories, or expand a category to pick individual items.',
      'export.all': 'Select all', 'export.none': 'Clear', 'export.run': 'Export & download',
      'export.busy': 'Reading assets…', 'export.empty': 'Select at least one asset', 'export.done': 'Download started: {name}',
      'export.selected': '{n} selected · about {size}', 'export.expand': 'Expand', 'export.collapse': 'Collapse',
      'export.unavailable': 'Nothing portable here', 'export.warn': 'Backup note: ',
      'export.badChunk': 'Invalid chunk offset while reading backup', 'export.sizeMismatch': 'Downloaded size does not match the backup',
      'export.handoff': 'The backup file has been downloaded. Copy it to the new device, then switch to the Import tab to finish.',
      'export.toImport': 'Go to Import',
      'import.title': 'Import from a backup', 'import.desc': 'Pick a backup file, review the differences, then decide each conflict.',
      'import.pick': 'Choose a backup file (.dshpack)', 'import.selected': 'Selected: {name} ({size})',
      'import.max': 'File must be between 1 byte and {max}', 'import.upload': 'Upload & inspect',
      'import.uploading': 'Uploading…', 'import.progress': 'Uploaded {n}%', 'import.cancel': 'Cancel and discard',
      'import.bulkLocal': 'Keep local for all conflicts', 'import.bulkIncoming': 'Use backup for all conflicts',
      'import.disabledReason': 'Import cannot be confirmed yet: ',
      'import.previewTitle': 'Inspection result', 'import.source': 'Source: {profile} · {platform} · {created}',
      'import.new': '{n} new', 'import.same': '{n} unchanged', 'import.conflict': '{n} conflicts', 'import.blocked': '{n} blocked',
      'import.conflicts': "Conflicts", 'import.noConflicts': 'No conflicts — you can import directly.',
      'import.keepLocal': 'Keep local', 'import.useIncoming': 'Use backup', 'import.needChoices': '{n} conflicts still need a decision',
      'import.trust': 'I confirm this backup comes from a trusted device', 'import.trustHint': 'Backups may contain private content or keys you entered manually.',
      'import.allowPlugins': 'Allow plugin changes', 'import.pluginsHint': 'Plugin changes may run npm installs or version changes; skipped when unchecked.',
      'import.apply': 'Confirm import', 'import.applying': 'Importing…', 'import.needTrust': 'Confirm the backup is trusted first',
      'import.resultTitle': 'Import finished', 'import.applied': '{n} applied', 'import.skipped': '{n} skipped',
      'import.restart': 'Restart DSH to use the imported assets.', 'import.rollback': 'Previous files saved, rollback id: {id}',
      'import.again': 'Start another import',
      'generic.error': 'Operation failed',
      "import.schedules": "Automations",
      "import.scheduleHint": "Imported tasks stay paused. Review the time zone, workspace, session and preset before enabling manually. Pause the old copy first to avoid duplicate runs.",
      "import.scheduleStatus.new": "Will import paused",
      "import.scheduleStatus.same": "Already exists; unchanged",
      "import.scheduleStatus.blocked": "Cannot import",
      "import.scheduleTarget.new": "New session each run",
      "import.scheduleTarget.new_once": "One dedicated session",
      "import.scheduleTarget.session": "Existing session",
      "import.pausedSchedules": "{n} automations imported and paused.",
      "import.workspaces": "Workspaces (optional)",
      "import.workspacesHint": "Enter an existing absolute folder and refresh the preview. Registering a workspace requires a path even if unchanged. For session-only imports the unchanged path can be left blank. Project files and historical links are not changed.",
       "import.registry": "Sidebar workspace registration",
       "import.registry.new": "Will register",
       "import.registry.same": "Already registered; keep local name",
       "import.registry.blocked": "Will not register",
       "import.dependencies": "Dependencies on this device",
       "import.dependenciesHint": "Local registration check only; no commands, provider settings or credentials are copied, and no remote services are contacted.",
       "import.dep.present": "Registered",
       "import.dep.registered": "Provider registered; check sign-in and model availability",
       "import.dep.missing": "Not found locally",
       "import.dep.check": "Found; check configuration",
       "import.dep.unknown": "Not verified",
       "import.dep.modelMissing": "Provider not registered; keep the local model unless imported plugins supply it",
       "import.instructions": "Workspace instructions",
       "import.instructionsHint": "Only .review.txt copies are staged. Project files are not overwritten, and these copies are not loaded as instructions.",
      "import.recheck": "Refresh preview",
      "import.relocated": "{n} relocated; {f} kept at original locations.",
      "import.keepDefault": "Unchanged choices keep the local version.",
      "import.memory": "Reconnect Hindsight memory",
    };

    const ApiContext = createContext(null);
    const useApi = () => useContext(ApiContext);
    const fill = (s, vars) => String(s).replace(/\{(\w+)\}/g, (_, k) => (vars && vars[k] !== undefined ? String(vars[k]) : ''));

    function fmtBytes(n) {
      if (!Number.isFinite(n) || n < 0) return '—';
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
      return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
    }
    function b64ToBytes(b64) {
      const bin = atob(String(b64 || ''));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
      return out;
    }
    function bytesToB64(bytes) {
      let out = '';
      for (let i = 0; i < bytes.length; i += B64_STEP) {
        let part = '';
        const end = Math.min(i + B64_STEP, bytes.length);
        for (let j = i; j < end; j++) part += String.fromCharCode(bytes[j]);
        out += btoa(part);
      }
      return out;
    }
    function triggerDownload(blob, filename) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename || 'backup.dshpack';
      a.style.display = 'none';
      document.body.appendChild(a);
      try { a.click(); } finally { a.remove(); }
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    const STYLE = `
.dsh-am-root{box-sizing:border-box;max-width:1000px;margin:0 auto;padding:24px 28px 56px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.55}
.dsh-am-root *{box-sizing:border-box}
.dsh-am-h1{font-size:20px;font-weight:600;margin:0 0 6px}
.dsh-am-sub{margin:0 0 18px;color:var(--dsw-alias-label-secondary)}
.dsh-am-tabs{display:flex;gap:4px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:18px}
.dsh-am-tab{appearance:none;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);padding:9px 14px;font-size:13px;cursor:pointer}
.dsh-am-tab[data-active="true"]{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary)}
.dsh-am-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:16px;margin-bottom:14px}
.dsh-am-card h2{font-size:15px;font-weight:600;margin:0 0 4px}
.dsh-am-card p{margin:0;color:var(--dsw-alias-label-secondary)}
.dsh-am-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dsh-am-grow{flex:1 1 auto}
.dsh-am-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-button-tool-bar-fill);color:var(--dsw-alias-label-primary);border-radius:7px;padding:7px 13px;font-size:13px;cursor:pointer}
.dsh-am-btn:hover:not(:disabled){background:var(--dsw-alias-button-tool-bar-hover)}
.dsh-am-btn:disabled{opacity:.45;cursor:not-allowed}
.dsh-am-btn:focus-visible,.dsh-am-tab:focus-visible,.dsh-am-choice:focus-visible,.dsh-am-x:focus-visible,.dsh-am-check:focus-within .dsh-am-box,.dsh-am-file:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dsh-am-btn-primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-on-color)}
.dsh-am-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}
.dsh-am-btn-quiet{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary);padding:5px 8px}
.dsh-am-btn-quiet:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dsh-am-check{display:flex;align-items:flex-start;gap:9px;cursor:pointer;position:relative}
.dsh-am-box{width:16px;height:16px;flex:0 0 16px;margin-top:2px;border:1px solid var(--dsw-alias-border-l3);border-radius:4px;display:grid;place-items:center;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-on-color);font-size:11px;line-height:1}
.dsh-am-box[data-checked="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.dsh-am-box[data-mixed="true"]{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.dsh-am-box[data-mixed="true"]::after{content:"";display:block;width:8px;height:2px;border-radius:1px;background:var(--dsw-alias-brand-primary)}
.dsh-am-native{position:absolute;opacity:0;width:1px;height:1px;margin:0}
.dsh-am-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(268px,1fr));gap:10px;margin-top:14px}
.dsh-am-cat{border:1px solid var(--dsw-alias-border-l1);border-radius:9px;padding:12px;background:var(--dsw-alias-bg-layer-2)}
.dsh-am-cat-head{display:flex;align-items:flex-start;gap:9px}
.dsh-am-cat-body{flex:1;min-width:0}
.dsh-am-cat-title{font-weight:600}
.dsh-am-cat-desc{font-size:12px;color:var(--dsw-alias-label-secondary);margin-top:2px}
.dsh-am-cat-meta{font-size:11px;color:var(--dsw-alias-label-tertiary);margin-top:4px}
.dsh-am-items{margin:10px 0 0 25px;display:flex;flex-direction:column;gap:6px;max-height:200px;overflow:auto}
.dsh-am-item{font-size:12px;word-break:break-word}
.dsh-am-item-size{color:var(--dsw-alias-label-tertiary);margin-left:6px;white-space:nowrap}
.dsh-am-msgs{display:flex;flex-direction:column;gap:6px;margin:10px 0}
.dsh-am-msg{display:flex;gap:8px;align-items:flex-start;padding:8px 10px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);border-left:3px solid var(--dsw-alias-state-idle-primary)}
.dsh-am-msg[data-kind="warn"]{border-left-color:var(--dsw-alias-state-warn-primary)}
.dsh-am-msg[data-kind="error"]{border-left-color:var(--dsw-alias-state-error-primary)}
.dsh-am-msg[data-kind="ok"]{border-left-color:var(--dsw-alias-state-success-primary)}
.dsh-am-x{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;margin-left:auto;font-size:14px;line-height:1}
.dsh-am-note{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:10px 12px;margin:8px 0;color:var(--dsw-alias-label-secondary)}
.dsh-am-meta{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dsh-am-counts{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}
.dsh-am-count{border:1px solid var(--dsw-alias-border-l1);border-radius:7px;padding:6px 10px;background:var(--dsw-alias-bg-layer-2)}
.dsh-am-count[data-kind="conflict"]{border-color:var(--dsw-alias-state-warn-primary)}
.dsh-am-count[data-kind="blocked"]{border-color:var(--dsw-alias-state-error-primary)}
.dsh-am-conflict{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:10px 12px;margin:8px 0}
.dsh-am-conflict-title{font-weight:600;margin-bottom:6px}
.dsh-am-values{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px}
.dsh-am-value{font-size:12px;color:var(--dsw-alias-label-secondary);word-break:break-all;background:var(--dsw-alias-bg-layer-2);border-radius:5px;padding:6px 8px}
.dsh-am-value b{display:block;color:var(--dsw-alias-label-tertiary);font-weight:500;margin-bottom:2px}
.dsh-am-choice{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:6px;padding:5px 10px;font-size:12px;cursor:pointer;margin-right:6px}
.dsh-am-choice[data-active="true"]{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-interactive-bg-hover-accent);color:var(--dsw-alias-label-primary)}
.dsh-am-choice[data-active="true"][data-value="incoming"]{border-color:var(--dsw-alias-state-warn-primary)}
.dsh-am-file-label{display:block;font-size:12px;color:var(--dsw-alias-label-secondary);margin-top:8px}
.dsh-am-file{display:block;width:100%;font-size:12px;margin:6px 0 8px;color:var(--dsw-alias-label-secondary)}
.dsh-am-progress{margin-top:8px}
.dsh-am-bar{height:5px;border-radius:3px;background:var(--dsw-alias-bg-layer-3);overflow:hidden;margin-top:4px}
.dsh-am-bar > i{display:block;height:100%;background:var(--dsw-alias-brand-primary)}
.dsh-am-result{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:12px;background:var(--dsw-alias-bg-layer-2);margin:10px 0}
`;

    function Messages({ items, onDismiss }) {
      if (!items || !items.length) return null;
      return h('div', { className: 'dsh-am-msgs' }, items.map((m, i) => h('div', { className: 'dsh-am-msg', 'data-kind': m.kind || 'info', key: i },
        h('span', null, m.text),
        h('button', { type: 'button', className: 'dsh-am-x', 'aria-label': '×', onClick: () => onDismiss(i) }, '×')
      )));
    }

    function Checkbox({ checked, indeterminate, disabled, onChange, label, hint }) {
      const ref = useRef(null);
      useEffect(() => { if (ref.current) ref.current.indeterminate = !!indeterminate; }, [indeterminate]);
      return h('label', { className: 'dsh-am-check' },
        h('span', { className: 'dsh-am-box', 'data-checked': checked ? 'true' : 'false', 'data-mixed': indeterminate ? 'true' : 'false', 'aria-hidden': 'true' }, checked ? '✓' : ''),
        h('input', {
          ref, type: 'checkbox', className: 'dsh-am-native', checked, disabled, onChange,
          'aria-checked': indeterminate ? 'mixed' : checked,
        }),
        h('span', null, label, hint ? h('span', { className: 'dsh-am-meta' }, hint) : null)
      );
    }

    function CategoryCard({ cat, selected, expanded, onToggleCat, onToggleExpand, onToggleItem, t }) {
      const ids = (cat.items || []).map(i => i.id);
      const count = ids.filter(id => selected.has(id)).length;
      const all = ids.length > 0 && count === ids.length;
      const mixed = count > 0 && !all;
      const disabled = !!cat.unavailable || ids.length === 0;
      const isOpen = expanded.has(cat.id);
      return h('div', { className: 'dsh-am-cat', key: cat.id },
        h('div', { className: 'dsh-am-cat-head' },
          h(Checkbox, {
            checked: all, indeterminate: mixed, disabled,
            onChange: () => onToggleCat(cat),
            label: cat.label || cat.id,
          }),
          h('button', {
            type: 'button', className: 'dsh-am-btn dsh-am-btn-quiet', disabled: !ids.length,
            onClick: () => onToggleExpand(cat.id),
          }, isOpen ? t('export.collapse') : t('export.expand'))
        ),
        h('div', { className: 'dsh-am-cat-body' },
          cat.description ? h('div', { className: 'dsh-am-cat-desc' }, cat.description) : null,
          h('div', { className: 'dsh-am-cat-meta' }, disabled ? t('export.unavailable') : `${count}/${ids.length} · ${fmtBytes(cat.bytes)}`)
        ),
        isOpen && ids.length ? h('div', { className: 'dsh-am-items' }, (cat.items || []).map(item =>
          h(Checkbox, {
            key: item.id,
            checked: selected.has(item.id), disabled: !!(cat.unavailable),
            onChange: () => onToggleItem(item.id),
            label: h('span', null, item.label || item.id, h('span', { className: 'dsh-am-item-size' }, fmtBytes(item.bytes))),
          })
        )) : null
      );
    }

    function ExportPanel({ api, onSwitchTab }) {
      const t = api.t;
      const [inv, setInv] = useState(null);
      const [loadError, setLoadError] = useState('');
      const [selected, setSelected] = useState(() => new Set());
      const [expanded, setExpanded] = useState(() => new Set());
      const [busy, setBusy] = useState(false);
      const [messages, setMessages] = useState([]);

      const push = useCallback((kind, text) => setMessages(prev => [...prev, { kind, text }].slice(-40)), []);

      const load = useCallback(async () => {
        setLoadError('');
        try {
          const value = await api.call('inventory');
          setInv(value);
          // Nothing selected by default: the user must choose deliberately.
        } catch (e) { setLoadError(e && e.message ? e.message : String(e)); }
      }, [api]);

      useEffect(() => { let alive = true; load().then(() => { if (!alive) return; }); return () => { alive = false; }; }, [load]);

      const allIds = useMemo(() => {
        const out = [];
        for (const c of (inv && inv.categories) || []) if (!c.unavailable) for (const item of c.items || []) out.push(item.id);
        return out;
      }, [inv]);

      const toggleCat = cat => setSelected(prev => {
        const next = new Set(prev);
        const ids = (cat.items || []).map(i => i.id);
        const allSelected = ids.length && ids.every(id => next.has(id));
        for (const id of ids) { if (allSelected) next.delete(id); else next.add(id); }
        return next;
      });
      const toggleItem = id => setSelected(prev => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
      });
      const toggleExpand = id => setExpanded(prev => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
      });

      const selectedBytes = useMemo(() => {
        let sum = 0;
        for (const c of (inv && inv.categories) || []) for (const item of c.items || []) if (selected.has(item.id)) sum += item.bytes || 0;
        return sum;
      }, [inv, selected]);

      const doExport = async () => {
        if (!selected.size) { push('error', t('export.empty')); return; }
        setBusy(true);
        let token = null;
        try {
          const r = await api.call('export', { categories: [], itemIds: [...selected] });
          token = r.token;
          for (const w of r.warnings || []) push('warn', fill(t('export.warn'), {}) + w);
          const chunks = [];
          let total = 0;
          let offset = 0;
          while (offset < r.size) {
            const c = await api.call('read', { token, offset });
            const bytes = b64ToBytes(c.data);
            chunks.push(bytes);
            total += bytes.length;
            if (!Number.isSafeInteger(c.nextOffset) || c.nextOffset <= offset) throw new Error(t('export.badChunk'));
            offset = c.nextOffset;
          }
          if (total !== r.size) throw new Error(t('export.sizeMismatch'));
          const out = new Uint8Array(total);
          let p = 0;
          for (const chunk of chunks) { out.set(chunk, p); p += chunk.length; }
          triggerDownload(new Blob([out], { type: 'application/gzip' }), r.filename);
          push('ok', fill(t('export.done'), { name: r.filename }));
          push('info', t('export.handoff'));
        } catch (e) { push('error', e && e.message ? e.message : t('generic.error')); }
        finally {
          if (token) { try { await api.call('discard', { token }); } catch (_) { /* already gone */ } }
          setBusy(false);
        }
      };

      return h('div', null,
        h('div', { className: 'dsh-am-card' },
          h('h2', null, t('export.title')),
          h('p', null, t('export.desc')),
          !inv && !loadError ? h('div', { className: 'dsh-am-note' }, t('export.loading')) : null,
          loadError ? h('div', { className: 'dsh-am-note' }, t('export.loadError'), loadError,
            h('button', { type: 'button', className: 'dsh-am-btn dsh-am-btn-quiet', onClick: load }, t('export.retry'))) : null,
          inv ? h('div', { className: 'dsh-am-row', style: { marginTop: '12px' } },
            h('button', { type: 'button', className: 'dsh-am-btn dsh-am-btn-quiet', disabled: busy, onClick: () => setSelected(new Set(allIds)) }, t('export.all')),
            h('button', { type: 'button', className: 'dsh-am-btn dsh-am-btn-quiet', disabled: busy, onClick: () => setSelected(new Set()) }, t('export.none')),
            h('span', { className: 'dsh-am-grow' }),
            h('span', { className: 'dsh-am-meta' }, fill(t('export.selected'), { n: selected.size, size: fmtBytes(selectedBytes) }))
          ) : null,
          inv ? h('div', { className: 'dsh-am-grid' }, (inv.categories || []).map(cat =>
            h(CategoryCard, {
              key: cat.id, cat, selected, expanded, t,
              onToggleCat: () => toggleCat(cat),
              onToggleExpand: () => toggleExpand(cat.id),
              onToggleItem: toggleItem,
            })
          )) : null,
          inv && (inv.warnings || []).length ? h('details', { className: 'dsh-am-note' },
            h('summary', null, t('export.warn') + ` ${inv.warnings.length}`),
            inv.warnings.map((w, i) => h('div', { key: i }, '· ' + w))
          ) : null,
          Messages({ items: messages, onDismiss: i => setMessages(prev => prev.filter((_, j) => j !== i)) }),
          h('div', { className: 'dsh-am-row' },
            h('button', { type: 'button', className: 'dsh-am-btn dsh-am-btn-primary', disabled: busy || !selected.size, onClick: doExport },
              busy ? t('export.busy') : t('export.run')),
            onSwitchTab && messages.some(m => m.kind === 'ok')
              ? h('button', { type: 'button', className: 'dsh-am-btn', onClick: () => onSwitchTab('import') }, t('export.toImport'))
              : null
          )
        )
      );
    }

    function ImportPanel({ api }) {
      const t = api.t;
      const tokenRef = useRef(null);
      const [file, setFile] = useState(null);
      const [phase, setPhase] = useState('pick');
      const [maxBytes, setMaxBytes] = useState(128 * 1024 * 1024);
      const [progress, setProgress] = useState(0);
      const [preview, setPreview] = useState(null);
      const [choices, setChoices] = useState({});
      const [mapping, setMapping] = useState({});
      const [mappingDirty, setMappingDirty] = useState(false);
      const [trust, setTrust] = useState(false);
      const [allowPlugins, setAllowPlugins] = useState(false);
      const [result, setResult] = useState(null);
      const [messages, setMessages] = useState([]);
      const [busy, setBusy] = useState(false);

      const push = useCallback((kind, text) => setMessages(prev => [...prev, { kind, text }].slice(-40)), []);

      useEffect(() => {
        api.call('inventory').then(v => { if (Number.isSafeInteger(v.maxArchiveBytes)) setMaxBytes(v.maxArchiveBytes); }).catch(() => {});
      }, [api]);
      useEffect(() => () => {
        const token = tokenRef.current;
        if (token) { api.call('discard', { token }).catch(() => {}); }
      }, [api]);

      const reset = async () => {
        const token = tokenRef.current;
        if (token) { try { await api.call('discard', { token }); } catch (_) { /* already gone */ } }
        tokenRef.current = null;
        setFile(null); setPhase('pick'); setProgress(0); setPreview(null); setChoices({});
        setMapping({}); setMappingDirty(false); setTrust(false); setAllowPlugins(false); setResult(null); setMessages([]);
      };

      const startUpload = async () => {
        if (!file || busy) return;
        if (file.size <= 0 || file.size > maxBytes) { push('error', fill(t('import.max'), { max: fmtBytes(maxBytes) })); return; }
        setBusy(true); setProgress(0); setMessages([]);
        if (tokenRef.current) await api.call('discard', { token: tokenRef.current }).catch(() => {});
        tokenRef.current = null;
        try {
          const r = await api.call('begin', { size: file.size });
          tokenRef.current = r.token;
          let offset = 0;
          while (offset < file.size) {
            const end = Math.min(file.size, offset + CHUNK);
            const buf = await file.slice(offset, end).arrayBuffer();
            const data = bytesToB64(new Uint8Array(buf));
            const res = await api.call('upload', { token: r.token, offset, data });
            if (!Number.isSafeInteger(res.nextOffset) || res.nextOffset <= offset) throw new Error(t('export.badChunk'));
            offset = res.nextOffset;
            setProgress(Math.floor(offset * 100 / file.size));
          }
          const pv = await api.call('preview', { token: r.token });
          setPreview(pv); setChoices({}); setPhase('preview');
        } catch (e) { push('error', e && e.message ? e.message : t('generic.error')); }
        finally { setBusy(false); }
      };

      const refreshPreview = async () => {
        setBusy(true); setMappingDirty(true); setMessages([]);
        try {
          const pv = await api.call('preview', { token: tokenRef.current, mapping:Object.fromEntries(Object.entries(mapping).filter(([,v])=>v.trim()).map(([k,v])=>[k,v.trim()])) });
          setPreview(pv); setMapping(pv.mapping || {}); setChoices({}); setMappingDirty(false);
        } catch(e) { push('error',e?.message || t('generic.error')); }
        finally { setBusy(false); }
      };
      const conflicts = (preview && preview.conflicts) || [];
      const doApply = async () => {
        if (busy || mappingDirty) return;
        if (!trust) { push('error', t('import.needTrust')); return; }
        setBusy(true);
        try {
          const r = await api.call('apply', { token: tokenRef.current, previewId:preview.previewId, choices, allowPlugins, trust });
          setResult(r); setPhase('done'); tokenRef.current = null;
        } catch (e) { push('error', e && e.message ? e.message : t('generic.error')); }
        finally { setBusy(false); }
      };

      const dependencyChecklist = data => (data.dependencies?.length || data.models?.length) ? h('details',{className:'dsh-am-note',open:true},h('summary',null,t('import.dependencies')),h('p',null,t('import.dependenciesHint')),
             ...(data.dependencies||[]).map(r=>h('div',{key:r.id,style:{overflowWrap:'anywhere'}},r.type==='mcp'?'MCP':'Agent',' · ',r.name,' · ',t('import.dep.'+r.status))),
             ...(data.models||[]).map(r=>h('div',{key:r.provider+' '+r.model,style:{overflowWrap:'anywhere'}},r.provider,' / ',r.model,' · ',t(r.status==='missing'?'import.dep.modelMissing':'import.dep.'+r.status)))) : null;

       return h('div', { className: 'dsh-am-card' },
        h('h2', null, t('import.title')),
        h('p', null, t('import.desc')),

        phase === 'pick' ? h('div', null,
          h('label', { className: 'dsh-am-file-label', htmlFor: 'dsh-am-file-input' }, t('import.pick')),
          h('input', {
            id: 'dsh-am-file-input', type: 'file', className: 'dsh-am-file', accept: '.dshpack,application/gzip,application/octet-stream',
            onChange: e => { const f = e.target.files && e.target.files[0]; setFile(f || null); setMessages([]); },
          }),
          file ? h('div', { className: 'dsh-am-meta' }, fill(t('import.selected'), { name: file.name, size: fmtBytes(file.size) })) : null,
          h('div', { className: 'dsh-am-row', style: { marginTop: '12px' } },
            h('button', { type: 'button', className: 'dsh-am-btn dsh-am-btn-primary', disabled: !file || busy, onClick: startUpload },
              busy ? t('import.uploading') : t('import.upload'))
          ),
          busy ? h('div', { className: 'dsh-am-progress', role: 'status', 'aria-live': 'polite' },
            h('div', { className: 'dsh-am-meta' }, fill(t('import.progress'), { n: progress })),
            h('div', { className: 'dsh-am-bar', 'aria-hidden': 'true' }, h('i', { style: { width: `${progress}%` } }))
          ) : null,
          Messages({ items: messages, onDismiss: i => setMessages(prev => prev.filter((_, j) => j !== i)) })
        ) : null,

        phase === 'preview' && preview ? h('div', null,
          h('h3', { style: { fontSize: '14px', margin: '14px 0 4px' } }, t('import.previewTitle')),
          h('div', { className: 'dsh-am-meta' }, fill(t('import.source'), {
            profile: [preview.source?.profile, preview.source?.dshVersion].filter(Boolean).join(' · ') || '—',
            platform: preview.source && preview.source.platform || '—',
            created: preview.source && preview.source.createdAt || '—',
          })),
          h('div', { className: 'dsh-am-counts' },
            h('span', { className: 'dsh-am-count' }, fill(t('import.new'), { n: preview.counts.new })),
            h('span', { className: 'dsh-am-count' }, fill(t('import.same'), { n: preview.counts.same })),
            h('span', { className: 'dsh-am-count', 'data-kind': 'conflict' }, fill(t('import.conflict'), { n: preview.counts.conflict })),
            h('span', { className: 'dsh-am-count', 'data-kind': 'blocked' }, fill(t('import.blocked'), { n: preview.counts.blocked }))
          ),
          preview.workspaces?.length ? h('details',{className:'dsh-am-note',open:true},
            h('summary',null,t('import.workspaces')), h('p',null,t('import.workspacesHint')),
            ...preview.workspaces.map(w=>h('label',{key:w.id,style:{display:'block',marginBottom:'8px'}},
              h('span',null,w.registryTitle ? `${w.registryTitle} · ${w.label}` : w.label),
              h('input',{className:'dsh-am-file',type:'text',style:{display:'block',width:'100%'},value:mapping[w.id] || '', disabled:busy,onChange:e=>{const value=e.target.value;setMapping(m=>({...m,[w.id]:value}));setMappingDirty(true);}}))),
            h('button',{type:'button',className:'dsh-am-btn',disabled:busy,onClick:refreshPreview},t('import.recheck')),
            !mappingDirty && (preview.relocated || preview.failed) ? h('p',null,fill(t('import.relocated'),{n:preview.relocated,f:preview.failed})) : null
          ) : null,
          preview.registrations?.length ? h('details',{className:'dsh-am-note',open:true},h('summary',null,t('import.registry')),
             ...preview.registrations.map(r=>h('div',{key:r.id,style:{overflowWrap:'anywhere'}},r.title,' · ',t('import.registry.'+r.status),r.target?' · '+r.target:null,r.reason&&r.status==='blocked'?' · '+r.reason:null))) : null,
           dependencyChecklist(preview),
           preview.instructions?.length ? h('details',{className:'dsh-am-note'},h('summary',null,t('import.instructions')),h('p',null,t('import.instructionsHint')),
             ...preview.instructions.map(r=>h('div',{key:r.id,style:{overflowWrap:'anywhere'}},r.filename,' · ',r.source))) : null,
           (preview.warnings || []).map((w, i) => h('div', { className: 'dsh-am-note', key: i }, w)),
          preview.schedules?.length ? h('details',{className:'dsh-am-note',open:true},h('summary',null,t('import.schedules')),h('p',null,t('import.scheduleHint')),
             ...preview.schedules.map(s=>h('div',{className:'dsh-am-conflict',key:s.id},h('b',null,s.title),' · ',t('import.scheduleStatus.'+s.status),
               h('div',{style:{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}},s.zone,' · ',s.rule),
               h('div',{style:{overflowWrap:'anywhere'}},[t('import.scheduleTarget.'+s.target),s.cwd,s.sessionId,s.preset].filter(Boolean).join(' · ')),s.check?h('div',null,s.check):null))) : null,
           preview.guidance?.length ? h('details', { className:'dsh-am-note', open:true }, h('summary', null,t('import.memory')), h('ol', null,...preview.guidance.map((w,i)=>h('li',{key:i},w)))) : null,
          h('h3', { style: { fontSize: '14px', margin: '14px 0 4px' } }, t('import.conflicts')),
          conflicts.length ? h('div',{className:'dsh-am-meta'},t('import.keepDefault')) : null,
          conflicts.length ? h('div', { className: 'dsh-am-row', style: { marginBottom: '8px' } },
            h('button', { type: 'button', className: 'dsh-am-btn dsh-am-btn-quiet', onClick: () => setChoices(Object.fromEntries(conflicts.map(c => [c.id, 'local']))) }, t('import.bulkLocal')),
          ) : null,
          conflicts.length ? conflicts.map(c => h('div', { className: 'dsh-am-conflict', key: c.id },
            h('div', { className: 'dsh-am-conflict-title' }, c.label || c.id),
            h('div', { className: 'dsh-am-values' },
              h('div', { className: 'dsh-am-value' }, h('b', null, t('import.keepLocal')), String(c.local)),
              h('div', { className: 'dsh-am-value' }, h('b', null, t('import.useIncoming')), String(c.incoming))
            ),
            h('button', { type: 'button', className: 'dsh-am-choice', 'data-active': choices[c.id] !== 'incoming', 'data-value': 'local', 'aria-pressed': choices[c.id] !== 'incoming', onClick: () => setChoices(prev => ({ ...prev, [c.id]: 'local' })) }, t('import.keepLocal')),
            h('button', { type: 'button', className: 'dsh-am-choice', 'data-active': choices[c.id] === 'incoming', 'data-value': 'incoming', 'aria-pressed': choices[c.id] === 'incoming', onClick: () => setChoices(prev => ({ ...prev, [c.id]: 'incoming' })) }, t('import.useIncoming'))
          )) : h('div', { className: 'dsh-am-note' }, t('import.noConflicts')),
          h('div', { style: { marginTop: '12px' } },
            h(Checkbox, { checked: trust, onChange: e => setTrust(e.target.checked), label: t('import.trust'), hint: t('import.trustHint') }),
            h(Checkbox, { checked: allowPlugins, onChange: e => setAllowPlugins(e.target.checked), label: t('import.allowPlugins'), hint: t('import.pluginsHint') })
          ),
          Messages({ items: messages, onDismiss: i => setMessages(prev => prev.filter((_, j) => j !== i)) }),
          (busy || !trust || mappingDirty) ? h('div', { className: 'dsh-am-meta', role: 'status' },
            t('import.disabledReason') + [busy ? t('import.applying') : null, !trust ? t('import.needTrust') : null, mappingDirty ? t('import.recheck') : null].filter(Boolean).join('；')
          ) : null,
          h('div', { className: 'dsh-am-row', style: { marginTop: '6px' } },
            h('button', { type: 'button', className: 'dsh-am-btn dsh-am-btn-primary', disabled: busy || !trust || mappingDirty, onClick: doApply }, busy ? t('import.applying') : t('import.apply')),
            h('button', { type: 'button', className: 'dsh-am-btn', disabled: busy, onClick: reset }, t('import.cancel'))
          )
        ) : null,

        phase === 'done' && result ? h('div', null,
          h('div', { className: 'dsh-am-result' },
            h('h3', { style: { fontSize: '14px', margin: '0 0 8px' } }, t('import.resultTitle')),
            h('div', null, fill(t('import.applied'), { n: result.applied }), ' · ', fill(t('import.skipped'), { n: result.skipped })),
            result.pausedSchedules ? h('div',{className:'dsh-am-note'},fill(t('import.pausedSchedules'),{n:result.pausedSchedules})) : null,
             result.restartRequired ? h('div', { className: 'dsh-am-note' }, t('import.restart')) : null,
            result.rollbackId ? h('div', { className: 'dsh-am-meta' }, fill(t('import.rollback'), { id: result.rollbackId })) : null,
            dependencyChecklist(result),
             (result.warnings || []).map((w, i) => h('div', { className: 'dsh-am-note', key: i }, w))
          ),
          Messages({ items: messages, onDismiss: i => setMessages(prev => prev.filter((_, j) => j !== i)) }),
          h('button', { type: 'button', className: 'dsh-am-btn', onClick: reset }, t('import.again'))
        ) : null
      );
    }

    function MigrationPage() {
      const api = useApi();
      const t = api.t;
      const [tab, setTab] = useState('export');
      return h('div', { className: 'dsh-am-root' },
        h('style', { dangerouslySetInnerHTML: { __html: STYLE } }),
        h('h1', { className: 'dsh-am-h1' }, t('title')),
        h('p', { className: 'dsh-am-sub' }, t('subtitle')),
        h('div', { className: 'dsh-am-tabs', role: 'tablist' },
          h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'export', className: 'dsh-am-tab', 'data-active': tab === 'export', onClick: () => setTab('export') }, t('tab.export')),
          h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'import', className: 'dsh-am-tab', 'data-active': tab === 'import', onClick: () => setTab('import') }, t('tab.import'))
        ),
        h('div', { style: { display: tab === 'export' ? undefined : 'none' } },
          h(ExportPanel, { api, onSwitchTab: setTab })
        ),
        h('div', { style: { display: tab === 'import' ? undefined : 'none' } },
          h(ImportPanel, { api })
        )
      );
    }

    function PanelIcon({ size }) {
      const s = size || 20;
      return h('svg', { viewBox: '0 0 24 24', width: s, height: s, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M4 7.5h16M4 12h16M4 16.5h10' }),
        h('path', { d: 'M16 19l3-3-3-3' })
      );
    }

    function* apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-asset-migration: dictionaries');
      const t = ctx.locale.bind(NS);
      const api = {
        ctx, t,
        async call(action, params) {
          const url = new URL('api/asset-migration', document.baseURI);
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action, ...(params || {}) }),
          });
          if (!response.ok) throw new Error(t('generic.error') + ' (HTTP ' + response.status + ')');
          const result = await response.json();
          if (!result || result.ok === false) {
            const err = result && result.error;
            throw new Error((err && err.message) || t('generic.error'));
          }
          return result.value;
        },
      };
      const Panel = props => h(ApiContext.Provider, { value: api }, h(MigrationPage, props));
      yield ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id: PANEL_ID, order: 30, locale: NS, label: () => t('panel'),
      }, PanelIcon));
      yield ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main', key: PANEL_ID, locale: NS,
      }, Panel));
    }

    return { inject: ['slots', 'locale', 'layout', 'connection'], apply };
  },
});
