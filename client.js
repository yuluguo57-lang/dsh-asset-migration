window.__ModuleLoader__.load({
  id: 'dsh-asset-migration',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useMemo, useCallback, useContext, createContext } = React;

    const NS = 'assetMigration';
    const PANEL_ID = 'asset-migration';
    const CHUNK = 1024 * 1024; // 1 MiB chunks: fewer HTTP round trips on import
    const B64_STEP = 3 * 16384; // divisible by 3 so btoa() parts concatenate safely

    const zh = {
      panel: '资产迁移', title: '资产迁移', subtitle: '在这台设备导出可移植资产，或在新设备导入备份。备份不加密，请仅在可信设备之间传输。',
      'tab.export': '导出备份', 'tab.import': '导入备份',
      'export.loading': '正在盘点本设备资产…', 'export.retry': '重试', 'export.loadError': '盘点失败：',
      'export.title': '选择要导出的资产', 'export.desc': '可搜索类别或条目；点类别名称展开，勾选要迁移的内容。共 13 类，含自动化任务。',
      'export.all': '全选', 'export.none': '清空', 'export.run': '导出并下载备份',
      'export.busy': '正在读取资产…', 'export.empty': '请至少选择一项资产', 'export.done': '已开始下载：{name}（{size}）',
      'export.saved': '这些文件原本共 {from}，备份压缩后 {to}（约 {percent}%）。会话会被重打包但内容不变，导入照样可用。',
      'export.inUse': '当前使用', 'export.original': '原始大小',
      'export.sanitize': '脱敏后导出（清洗备份副本中的路径和密钥，源文件不变）',
      'export.appearanceNote': '外观素材里的照片、视频几乎无法压缩。「全选」只包含当前正在用的那张壁纸；其余图片只是候选，需要时可单独勾选。',
      'export.selected': '已选 {n} 项 · 原始 {size}', 'export.expand': '展开条目', 'export.collapse': '收起条目',
      'export.search': '搜索类别或条目', 'export.results': '{n} 类 · {m} 项可用', 'export.resultsEmpty': '没有匹配的类别或条目', 'export.sticky': '已固定在底部，滚动时也能导出', 'export.selectCategory': '选择或取消分类：{name}', 'export.scroll': '资产分类列表，可滚动查看全部 13 类',
      'export.unavailable': '当前无可迁移条目', 'export.warn': '备份提示：',
      'export.badChunk': '读取备份时收到无效的片段位置', 'export.sizeMismatch': '下载大小与备份声明不一致',
      'export.handoff': '备份文件已生成并保存到下载目录。请把它复制到新设备，再切换到「导入备份」完成导入。',
      'export.toImport': '切换到导入备份',
      'import.scroll': '导入详情，可上下滚动',
      'import.noneReady': '目前没有可以写入的项目', 'import.ready': '待导入 {n} 项',
      'import.noneNext': '本机尚未修改。查看下方原因；解决后更新预检，或换一份备份。',
      'import.sameNext': '相同内容已经在本机，不需要重复导入。',
      'import.conflictNext': '如需使用备份版本，请在下方选择；默认保留本机。',
      'import.noWrites': '没有写入任何资产', 'import.partial': '部分资产已导入',
      'import.next': '下一步', 'import.original': '沿用旧路径', 'import.localFolder': '这台电脑上的项目文件夹',
      'import.pathExample': '粘贴完整文件夹路径', 'import.pathDirty': '路径已修改，请先更新预检。',
      'import.pathNext': '如果要恢复工作区入口，请指定一个本机已存在的文件夹，再点「更新预检」。',
      'import.scheduleNext': '这是自动化兼容问题，填写路径不能解决。请核对目标 DSH 版本和更新后的插件；若仍被跳过，可在「自动化」里手动重建，确认后再启用。',
      'import.ruleNext': '目标版本不接受这条定时规则。请在「自动化」里手动重建，并核对时区及执行目标。',
      'import.genericNext': '不会覆盖本机。请核对对应资产或本机目录；调整后重新预检。',
      'import.mapFor': '旧电脑上的路径：{path}', 'import.guidanceNext': '以下是使用指引，不会自动修改本机。',
      'import.closePreview': '选择其他备份', 'import.checking': '正在更新预检…',
      'import.title': '从备份导入', 'import.desc': '上传备份后先看自动跳过的项目，再对冲突做选择，最后确认导入。',
      'import.pick': '选择备份文件（.dshpack）', 'import.selected': '已选择：{name}（{size}）',
      'import.max': '文件必须在 1 字节至 {max} 之间', 'import.upload': '上传并预检',
      'import.uploading': '正在上传…', 'import.progress': '上传进度 {n}%', 'import.cancel': '取消并放弃本次操作',
      'import.phase.upload': '正在上传备份…', 'import.phase.unpack': '正在解包备份…', 'import.phase.preview': '正在预检导入方案…', 'import.phase.apply': '正在导入资产…', 'import.phase.idle': '正在处理…', 'import.phase.detail': '{label} {n}/{total}',
      'import.bulkLocal': '冲突项全部保留本地', 'import.bulkIncoming': '冲突项全部使用备份',
      'import.disabledReason': '尚不能确认导入：',
      'import.previewTitle': '预检结果', 'import.source': '备份来源：{profile} · {platform} · {created}',
      'import.new': '新增 {n}', 'import.same': '相同 {n}', 'import.conflict': '待选择 {n}', 'import.blocked': '自动跳过 {n}',
      'import.conflicts': "需要你选择", 'import.noConflicts': '没有需要选择的冲突项。',
      'import.help': '先检查备份；确认之前不会写入本机。', 'import.step1': '① 先看问题', 'import.step2': '② 再做选择', 'import.step3': '③ 确认导入',
      'import.blockedHelp': '以下项目无法安全导入，已自动跳过，不需要你处理。', 'import.blockedNone': '没有自动跳过的项目。',
      'import.noticeOther': '其他说明（可展开）', 'import.noticeSkipped': '备份中未包含的项目（无需处理）',
      'import.action': '处理方式', 'import.actionHelp': '只有同名资产才会出现在这里。选择「保留本机」或「使用备份」，未选择时默认保留本机。',
      'import.keepLocal': '保留本地', 'import.useIncoming': '使用备份', 'import.needChoices': '还有 {n} 项冲突未做选择',
      'import.trust': '我确认此备份来自可信设备', 'import.trustHint': '用于防止误导入陌生文件；这不会自动登录或恢复账号。',
      'import.allowPlugins': '允许修改已安装插件', 'import.pluginsHint': '备份中未安装的插件会自动安装；已安装插件的版本或来源变更需勾选本项。',
      'import.includeDb': '连记忆数据库一起恢复', 'import.includeDbHint': '默认不覆盖本机记忆数据库；仅当确认要完全替换本机记忆时勾选。',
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
      "import.workspaces": "旧项目在这台电脑上放哪儿？",
      "import.workspacesHint": "这里只关联现有文件夹，不复制项目文件。换了位置，或想恢复侧栏的工作区入口，才需要指定位置；路径相同可点「沿用旧路径」。",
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
      'export.title': 'Choose assets to export', 'export.desc': 'Search categories or items; click a category name to expand it. All 13 categories include scheduled tasks.',
      'export.all': 'Select all', 'export.none': 'Clear', 'export.run': 'Export & download',
      'export.busy': 'Reading assets…', 'export.empty': 'Select at least one asset', 'export.done': 'Download started: {name} ({size})',
      'export.saved': 'Those files were {from}; the backup is {to} (about {percent}%). Sessions are repacked but their content is unchanged, so import still works.',
      'export.inUse': 'In use', 'export.original': 'original size',
      'export.sanitize': 'Sanitise backup (clean paths and secrets in the backup copy; source files are untouched)',
      'export.appearanceNote': 'Photos and videos under Appearance barely compress. "Select all" includes only the wallpaper currently in use; the rest are candidates you can tick individually.',
      'export.selected': '{n} selected · original {size}', 'export.expand': 'Expand', 'export.collapse': 'Collapse',
      'export.search': 'Search categories or items', 'export.results': '{n} categories · {m} items available', 'export.resultsEmpty': 'No matching categories or items', 'export.sticky': 'Pinned to the bottom; export stays reachable while scrolling', 'export.selectCategory': 'Select or clear category: {name}', 'export.scroll': 'Asset categories, scroll to see all 13',
      'export.unavailable': 'Nothing portable here', 'export.warn': 'Backup note: ',
      'export.badChunk': 'Invalid chunk offset while reading backup', 'export.sizeMismatch': 'Downloaded size does not match the backup',
      'export.handoff': 'The backup file has been downloaded. Copy it to the new device, then switch to the Import tab to finish.',
      'export.toImport': 'Go to Import',
      'import.scroll': 'Import details, scroll for more',
      'import.noneReady': 'Nothing is ready to write', 'import.ready': '{n} ready to import',
      'import.noneNext': 'Nothing has changed. Review the reasons below, then refresh the preview or choose another backup.',
      'import.sameNext': 'Identical items already exist here. No import is needed.',
      'import.conflictNext': 'Choose Use backup below if you want to replace a local item; local copies are kept by default.',
      'import.noWrites': 'No assets were written', 'import.partial': 'Some assets were imported',
      'import.next': 'Next step', 'import.original': 'Use old path', 'import.localFolder': 'Project folder on this computer',
      'import.pathExample': 'Paste the full folder path', 'import.pathDirty': 'The path changed. Refresh the preview first.',
      'import.pathNext': 'To restore the workspace shortcut, specify an existing local folder and refresh the preview.',
      'import.scheduleNext': 'Changing paths does not fix automation compatibility. Check the DSH version and update the plugin; if still skipped, recreate the task in Automations and review before enabling it.',
      'import.ruleNext': 'This DSH version rejects the rule. Recreate it in Automations and check its time zone and execution target.',
      'import.genericNext': 'Local assets were not overwritten. Check the asset or local folder and inspect again.',
      'import.mapFor': 'Path on the old device: {path}', 'import.guidanceNext': 'These instructions do not change anything on this device.',
      'import.closePreview': 'Choose another backup', 'import.checking': 'Refreshing preview…',
      'import.title': 'Import from a backup', 'import.desc': 'Upload a backup, review auto-skipped items, choose how to handle conflicts, then confirm.',
      'import.pick': 'Choose a backup file (.dshpack)', 'import.selected': 'Selected: {name} ({size})',
      'import.max': 'File must be between 1 byte and {max}', 'import.upload': 'Upload & inspect',
      'import.uploading': 'Uploading…', 'import.progress': 'Uploaded {n}%', 'import.cancel': 'Cancel and discard',
      'import.phase.upload': 'Uploading backup…', 'import.phase.unpack': 'Unpacking backup…', 'import.phase.preview': 'Inspecting import plan…', 'import.phase.apply': 'Importing assets…', 'import.phase.idle': 'Working…', 'import.phase.detail': '{label} {n}/{total}',
      'import.bulkLocal': 'Keep local for all conflicts', 'import.bulkIncoming': 'Use backup for all conflicts',
      'import.disabledReason': 'Import cannot be confirmed yet: ',
      'import.previewTitle': 'Inspection result', 'import.source': 'Source: {profile} · {platform} · {created}',
      'import.new': '{n} new', 'import.same': '{n} unchanged', 'import.conflict': '{n} to choose', 'import.blocked': '{n} auto-skipped',
      'import.conflicts': "Your choices", 'import.noConflicts': 'Nothing needs your choice.',
       'import.help': 'Inspect the backup first. Nothing is written until you confirm.', 'import.step1': '① Review issues', 'import.step2': '② Make choices', 'import.step3': '③ Confirm import',
       'import.blockedHelp': 'These items cannot be imported safely and were skipped automatically — no action needed.', 'import.blockedNone': 'No items were auto-skipped.',
      'import.noticeOther': 'Other notes (expandable)', 'import.noticeSkipped': 'Items not included in this backup (no action needed)',
       'import.action': 'Action', 'import.actionHelp': 'Only items that already exist here appear below. Choose Keep local or Use backup; the local copy is kept by default.',
      'import.keepLocal': 'Keep local', 'import.useIncoming': 'Use backup', 'import.needChoices': '{n} conflicts still need a decision',
      'import.trust': 'I confirm this backup comes from a trusted device', 'import.trustHint': 'This guards against accidental imports; it does not sign in or restore accounts.',
      'import.allowPlugins': 'Allow plugin changes', 'import.pluginsHint': 'Plugins missing from this device are installed automatically; tick this to allow version or source changes to already-installed plugins.',
      'import.includeDb': 'Restore the memory database too', 'import.includeDbHint': 'The local memory database is never overwritten by default; tick only if you intend to fully replace it.',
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
      "import.workspaces": "Where are the project folders on this computer?",
      "import.workspacesHint": "This only links existing folders; it does not copy files. Set a folder if it moved or you want its sidebar shortcut restored. Use old path if the location is unchanged.",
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
.dsh-am-root{box-sizing:border-box;max-width:1000px;margin:0 auto;padding:20px 24px 28px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.55}
.dsh-am-root[data-import=true]{width:100%;height:100%;max-height:var(--dsh-am-import-height,100dvh);min-height:0;display:flex;flex-direction:column;padding-bottom:12px}
.dsh-am-import-host,.dsh-am-import-card{min-height:0;flex:1;display:flex;flex-direction:column}
.dsh-am-import-host[hidden]{display:none}
.dsh-am-import-card{overflow:hidden}
.dsh-am-import-scroll{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;padding:2px 8px 12px 2px;margin:4px -3px 0 0}
.dsh-am-import-scroll::-webkit-scrollbar{width:12px}
.dsh-am-import-scroll::-webkit-scrollbar-thumb{background:#1d4ed8;border:2px solid var(--dsw-alias-bg-layer-1);border-radius:6px}
.dsh-am-import-scroll::-webkit-scrollbar-track{background:var(--dsw-alias-bg-layer-3);border-radius:6px}
.dsh-am-import-footer{flex:none;border-top:1px solid var(--dsw-alias-border-l1);padding-top:8px}
.dsh-am-import-issue{margin:8px 0;overflow-wrap:anywhere}
.dsh-am-import-heading{margin:2px 0 4px;font-size:15px}
.dsh-am-root *{box-sizing:border-box}
.dsh-am-h1{font-size:19px;font-weight:600;margin:0 0 4px}
.dsh-am-sub{margin:0 0 12px;color:var(--dsw-alias-label-secondary)}
.dsh-am-tabs{display:flex;gap:4px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:12px}
.dsh-am-tab{appearance:none;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);padding:9px 14px;font-size:13px;cursor:pointer}
.dsh-am-tab[data-active="true"]{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary)}
.dsh-am-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:14px;margin-bottom:12px}
.dsh-am-card h2{font-size:15px;font-weight:600;margin:0 0 4px}
.dsh-am-card p{margin:0;color:var(--dsw-alias-label-secondary)}
.dsh-am-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dsh-am-grow{flex:1 1 auto}
.dsh-am-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-button-tool-bar-fill);color:var(--dsw-alias-label-primary);border-radius:7px;padding:7px 13px;font-size:13px;cursor:pointer}
.dsh-am-btn:hover:not(:disabled){background:var(--dsw-alias-button-tool-bar-hover)}
.dsh-am-btn:disabled{opacity:.45;cursor:not-allowed}
.dsh-am-btn:focus-visible,.dsh-am-tab:focus-visible,.dsh-am-choice:focus-visible,.dsh-am-x:focus-visible,.dsh-am-check:focus-within .dsh-am-box,.dsh-am-file:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dsh-am-btn-primary{background:#1d4ed8;border-color:#1e40af;color:#fff;font-weight:700;font-size:14px;padding:10px 20px;box-shadow:0 2px 8px rgba(29,78,216,.35)}
.dsh-am-btn-primary:hover:not(:disabled){background:#1e40af}
.dsh-am-btn-primary:disabled{background:#94a3b8;border-color:#94a3b8;color:#fff;opacity:.9}
.dsh-am-btn-quiet{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary);padding:5px 8px}
.dsh-am-btn-quiet:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dsh-am-check{display:flex;align-items:flex-start;gap:9px;cursor:pointer;position:relative}
.dsh-am-box{width:16px;height:16px;flex:0 0 16px;margin-top:2px;border:1px solid var(--dsw-alias-border-l3);border-radius:4px;display:grid;place-items:center;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-on-color);font-size:11px;line-height:1}
.dsh-am-box[data-checked="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.dsh-am-box[data-mixed="true"]{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.dsh-am-box[data-mixed="true"]::after{content:"";display:block;width:8px;height:2px;border-radius:1px;background:var(--dsw-alias-brand-primary)}
.dsh-am-native{position:absolute;opacity:0;width:1px;height:1px;margin:0}
.dsh-am-scroll{max-height:min(52vh,420px);overflow-y:auto;overscroll-behavior:contain;margin-top:10px;padding-right:10px;scrollbar-width:thin;scrollbar-color:#1d4ed8 var(--dsw-alias-bg-layer-2)}
.dsh-am-scroll::-webkit-scrollbar{width:12px}
.dsh-am-scroll::-webkit-scrollbar-track{background:var(--dsw-alias-bg-layer-3);border-radius:6px}
.dsh-am-scroll::-webkit-scrollbar-thumb{background:#1d4ed8;border:2px solid var(--dsw-alias-bg-layer-1);border-radius:6px;min-height:36px}
.dsh-am-scroll::-webkit-scrollbar-thumb:hover{background:#1e40af}
.dsh-am-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(268px,1fr));gap:10px;margin-top:0}
.dsh-am-cat{border:1px solid var(--dsw-alias-border-l1);border-radius:9px;padding:10px 12px;background:var(--dsw-alias-bg-layer-2)}
.dsh-am-cat-head{display:flex;align-items:center;gap:8px}
.dsh-am-cat-name{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font-weight:600;font-size:13px;text-align:left;flex:1;min-width:0;display:flex;align-items:center;gap:5px;padding:2px 0}
.dsh-am-cat-name:disabled{cursor:default;opacity:.7}
.dsh-am-cat-chevron{color:var(--dsw-alias-label-tertiary);font-size:12px}
.dsh-am-cat-count{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dsh-am-cat-body{flex:1;min-width:0}
.dsh-am-cat-desc{font-size:11px;color:var(--dsw-alias-label-secondary);margin:5px 0 0;line-height:1.35}
.dsh-am-cat-meta{font-size:11px;color:var(--dsw-alias-label-tertiary);margin-top:4px}
.dsh-am-items{margin:8px 0 0 25px;display:flex;flex-direction:column;gap:5px;max-height:150px;overflow:auto}
.dsh-am-item{font-size:12px;word-break:break-word}
.dsh-am-item-size{color:var(--dsw-alias-label-tertiary);margin-left:6px;white-space:nowrap}
.dsh-am-tag{display:inline-block;margin-left:6px;padding:0 5px;border-radius:4px;font-size:10px;line-height:16px;background:rgba(29,78,216,.18);color:#93c5fd;border:1px solid rgba(29,78,216,.45)}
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
.dsh-am-step{font-size:14px;font-weight:700;margin:16px 0 6px;color:var(--dsw-alias-brand-primary)}
.dsh-am-action-col{display:flex;align-items:center;gap:8px;margin-top:8px}
.dsh-am-action-col .dsh-am-choice{margin-right:0}
.dsh-am-search{display:block;width:100%;margin:10px 0 4px;padding:7px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:13px}
.dsh-am-sticky{position:sticky;bottom:0;z-index:2;background:var(--dsw-alias-bg-layer-1);border-top:1px solid var(--dsw-alias-border-l1);margin-top:12px;padding:10px 0 2px;box-shadow:0 -4px 12px rgba(0,0,0,.06)}
`;

    function Messages({ items, onDismiss }) {
      if (!items || !items.length) return null;
      return h('div', { className: 'dsh-am-msgs' }, items.map((m, i) => h('div', { className: 'dsh-am-msg', 'data-kind': m.kind || 'info', key: i },
        h('span', null, m.text),
        h('button', { type: 'button', className: 'dsh-am-x', 'aria-label': '×', onClick: () => onDismiss(i) }, '×')
      )));
    }

    function Checkbox({ checked, indeterminate, disabled, onChange, label, hint, ariaLabel }) {
      const ref = useRef(null);
      useEffect(() => { if (ref.current) ref.current.indeterminate = !!indeterminate; }, [indeterminate]);
      return h('label', { className: 'dsh-am-check' },
        h('span', { className: 'dsh-am-box', 'data-checked': checked ? 'true' : 'false', 'data-mixed': indeterminate ? 'true' : 'false', 'aria-hidden': 'true' }, checked ? '✓' : ''),
        h('input', {
          ref, type: 'checkbox', className: 'dsh-am-native', checked, disabled, onChange,
          'aria-label': ariaLabel, 'aria-checked': indeterminate ? 'mixed' : checked,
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
      const catLabel = cat.label || cat.id;
      return h('div', { className: 'dsh-am-cat', key: cat.id },
        h('div', { className: 'dsh-am-cat-head' },
          h(Checkbox, {
            checked: all, indeterminate: mixed, disabled,
            onChange: () => onToggleCat(cat),
            label: '', ariaLabel: t('export.selectCategory').replace('{name}', catLabel),
          }),
          h('button', {
            type: 'button', className: 'dsh-am-cat-name', disabled: !ids.length,
            'aria-expanded': isOpen, onClick: () => onToggleExpand(cat.id),
          }, catLabel, h('span', { className: 'dsh-am-cat-chevron', 'aria-hidden': 'true' }, isOpen ? '▾' : '▸')),
          h('span', { className: 'dsh-am-cat-count' }, disabled ? t('export.unavailable') : `${count}/${ids.length} · ${fmtBytes(cat.bytes)}`)
        ),
        h('div', { className: 'dsh-am-cat-body' },
          cat.description ? h('div', { className: 'dsh-am-cat-desc' }, cat.description) : null
        ),
        isOpen && ids.length ? h('div', { className: 'dsh-am-items' }, (cat.items || []).map(item =>
          h(Checkbox, {
            key: item.id,
            checked: selected.has(item.id), disabled: !!(cat.unavailable),
            onChange: () => onToggleItem(item.id),
            label: h('span', null, item.label || item.id,
              item.inUse ? h('span', { className: 'dsh-am-tag' }, t('export.inUse')) : null,
              h('span', { className: 'dsh-am-item-size' }, fmtBytes(item.bytes))),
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
      const [query, setQuery] = useState('');
      const [sanitize, setSanitize] = useState(false);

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
        for (const c of (inv && inv.categories) || []) if (!c.unavailable) for (const item of c.items || []) {
          // Media under Appearance cannot be compressed, and only one wallpaper is
          // actually in use, so "select all" takes just that one unless asked.
          if (c.id === 'appearance' && item.inUse !== true) continue;
          out.push(item.id);
        }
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

      const filteredCategories = useMemo(() => {
        const q = query.trim().toLocaleLowerCase();
        if (!q) return (inv && inv.categories) || [];
        return ((inv && inv.categories) || []).map(cat => {
          const name = `${cat.id} ${cat.label || ''} ${cat.description || ''}`;
          if (name.toLocaleLowerCase().includes(q)) return cat;
          const items = (cat.items || []).filter(item => `${item.id} ${item.label || ''}`.toLocaleLowerCase().includes(q));
          return items.length ? { ...cat, items } : null;
        }).filter(Boolean);
      }, [inv, query]);
      const visibleItemCount = filteredCategories.reduce((n, c) => n + ((c.items || []).length), 0);

      const doExport = async () => {
        if (!selected.size) { push('error', t('export.empty')); return; }
        setBusy(true);
        let token = null;
        try {
          const r = await api.call('export', { categories: [], itemIds: [...selected], sanitize });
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
          triggerDownload(new Blob([out], { type: 'application/octet-stream' }), r.filename);
          push('ok', fill(t('export.done'), { name: r.filename, size: fmtBytes(total) }));
          if (Number.isFinite(r.sourceBytes) && r.sourceBytes > total) {
            push('info', fill(t('export.saved'), {
              from: fmtBytes(r.sourceBytes), to: fmtBytes(total),
              percent: String(Math.max(1, Math.round((total / r.sourceBytes) * 100))),
            }));
          }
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
          inv ? h('div', null,
            h('input', { className: 'dsh-am-search', type: 'search', value: query, placeholder: t('export.search'), 'aria-label': t('export.search'), onChange: e => setQuery(e.target.value) }),
            h('div', { className: 'dsh-am-meta', role: 'status' }, query.trim()
              ? filteredCategories.length ? fill(t('export.results'), { n: filteredCategories.length, m: visibleItemCount }) : t('export.resultsEmpty')
              : fill(t('export.results'), { n: (inv.categories || []).length, m: allIds.length }))
          ) : null,
          inv ? h('div', { className: 'dsh-am-scroll', tabIndex: 0, role: 'region', 'aria-label': t('export.scroll') },
            inv.categories && inv.categories.some(c => c.id === 'appearance' && (c.items || []).some(i => i.inUse !== true))
              ? h('div', { className: 'dsh-am-note' }, t('export.appearanceNote'))
              : null,
            h('div', { className: 'dsh-am-grid' }, filteredCategories.map(cat =>
            h(CategoryCard, {
              key: cat.id, cat, selected, expanded, t,
              onToggleCat: () => toggleCat(cat),
              onToggleExpand: () => toggleExpand(cat.id),
              onToggleItem: toggleItem,
            })
          ))) : null,
          inv ? h(Checkbox, { checked: sanitize, onChange: e => setSanitize(e.target.checked), label: t('export.sanitize') }) : null,
          inv && (inv.warnings || []).length ? h('details', { className: 'dsh-am-note' },
            h('summary', null, t('export.warn') + ` ${inv.warnings.length}`),
            inv.warnings.map((w, i) => h('div', { key: i }, '· ' + w))
          ) : null,
          Messages({ items: messages, onDismiss: i => setMessages(prev => prev.filter((_, j) => j !== i)) }),
          h('div', { className: 'dsh-am-sticky' },
            h('div', { className: 'dsh-am-row' },
              h('button', { type: 'button', className: 'dsh-am-btn dsh-am-btn-primary', disabled: busy || !selected.size, onClick: doExport },
                busy ? t('export.busy') : t('export.run')),
              onSwitchTab && messages.some(m => m.kind === 'ok')
                ? h('button', { type: 'button', className: 'dsh-am-btn', onClick: () => onSwitchTab('import') }, t('export.toImport'))
                : null,
              h('span', { className: 'dsh-am-grow' }),
              h('span', { className: 'dsh-am-meta', title: t('export.sticky') }, fill(t('export.selected'), { n: selected.size, size: fmtBytes(selectedBytes) }))
            )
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
      const [includeDb, setIncludeDb] = useState(false);
      const [result, setResult] = useState(null);
      const [messages, setMessages] = useState([]);
      const [busy, setBusy] = useState(false);
      const [progressInfo, setProgressInfo] = useState(null);

      const push = useCallback((kind, text) => setMessages(prev => [...prev, { kind, text }].slice(-40)), []);

      // Poll the backend phase while an operation is in flight. The `progress`
      // action bypasses the server queue, so this never triggers the old false
      // "迁移操作正在执行" error.
      useEffect(() => {
        if (!busy) { setProgressInfo(null); return; }
        let alive = true;
        const poll = () => {
          api.call('progress').then(v => { if (alive) setProgressInfo(v); }).catch(() => {});
        };
        poll();
        const id = setInterval(poll, 400);
        return () => { alive = false; clearInterval(id); };
      }, [busy, api]);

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
        setMapping({}); setMappingDirty(false); setTrust(false); setAllowPlugins(false); setIncludeDb(false); setResult(null); setMessages([]);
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
      const conflicts = preview?.conflicts || [];
      const ready = (preview?.counts.new || 0) + conflicts.filter(c => choices[c.id] === 'incoming').length;
      const next = a => t(a.reasonCode==='schedule-rule'?'import.ruleNext':a.category==='schedules'?'import.scheduleNext':a.category==='workspaces'?'import.pathNext':'import.genericNext');
      const issueRows = rows => (rows || []).map(a=>h('div',{key:a.id,className:'dsh-am-import-issue'},h('b',null,a.label),h('div',null,a.reason),h('div',{className:'dsh-am-meta'},t('import.next'),'：',next(a))));
      const folder = (id,value) => { setMapping(m=>({...m,[id]:value}));setMappingDirty(true); };
      const scroll = useRef(null);
      useEffect(()=>{if(scroll.current)scroll.current.scrollTop=0;},[phase,preview]);
      const doApply = async () => {
        if (busy || mappingDirty || !ready) return;
        if (!trust) { push('error', t('import.needTrust')); return; }
        setBusy(true);
        try {
          const r = await api.call('apply', { token: tokenRef.current, previewId:preview.previewId, choices, allowPlugins, trust, includeDb });
          setResult(r); setPhase('done'); tokenRef.current = null;
        } catch (e) { push('error', e && e.message ? e.message : t('generic.error')); }
        finally { setBusy(false); }
      };

      const dependencyChecklist = data => (data.dependencies?.length || data.models?.length) ? h('details',{className:'dsh-am-note'},h('summary',null,t('import.dependencies')),h('p',null,t('import.dependenciesHint')),
             ...(data.dependencies||[]).map(r=>h('div',{key:r.id,style:{overflowWrap:'anywhere'}},r.type==='mcp'?'MCP':'Agent',' · ',r.name,' · ',t('import.dep.'+r.status))),
             ...(data.models||[]).map(r=>h('div',{key:r.provider+' '+r.model,style:{overflowWrap:'anywhere'}},r.provider,' / ',r.model,' · ',t(r.status==='missing'?'import.dep.modelMissing':'import.dep.'+r.status)))) : null;

       return h('div', { className: 'dsh-am-card dsh-am-import-card' },
        h('h2', null, t('import.title')),
        h('p', null, t('import.help')),
        h('div',{className:'dsh-am-import-scroll',ref:scroll,tabIndex:0,role:'region','aria-label':t('import.scroll')},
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
            h('div', { className: 'dsh-am-meta' }, progressInfo && progressInfo.phase && progressInfo.phase !== 'idle'
              ? (progressInfo.total > 0
                  ? fill(t('import.phase.detail'), { label: t('import.phase.' + progressInfo.phase), n: progressInfo.done, total: progressInfo.total })
                  : t('import.phase.' + progressInfo.phase))
              : fill(t('import.progress'), { n: progress })),
            h('div', { className: 'dsh-am-bar', 'aria-hidden': 'true' }, h('i', { style: { width: `${progressInfo?.phase === 'unpack' || progressInfo?.phase === 'apply' ? (progressInfo.total ? Math.floor(progressInfo.done * 100 / progressInfo.total) : progress) : progress}%` } }))
          ) : null,
          Messages({ items: messages, onDismiss: i => setMessages(prev => prev.filter((_, j) => j !== i)) })
        ) : null,

        phase === 'preview' && preview ? h('div', null,
           h('h3',{className:'dsh-am-import-heading',role:'status'},ready?fill(t('import.ready'),{n:ready}):t('import.noneReady')),
           !ready ? h('p',null,t(conflicts.length?'import.conflictNext':preview.blocked?.length?'import.noneNext':preview.counts.same?'import.sameNext':'import.guidanceNext')) : null,
          h('div', { className: 'dsh-am-counts' },
            h('span', { className: 'dsh-am-count' }, fill(t('import.new'), { n: preview.counts.new })),
            h('span', { className: 'dsh-am-count' }, fill(t('import.same'), { n: preview.counts.same })),
            h('span', { className: 'dsh-am-count', 'data-kind': 'conflict' }, fill(t('import.conflict'), { n: preview.counts.conflict })),
            h('span', { className: 'dsh-am-count', 'data-kind': 'blocked' }, fill(t('import.blocked'), { n: preview.counts.blocked }))
          ),
           preview.blocked?.length ? h('div',{className:'dsh-am-note'},...issueRows(preview.blocked)) : null,
           preview.workspaces?.length ? h('details',{className:'dsh-am-note'},
             h('summary',null,t('import.workspaces')),h('p',null,t('import.workspacesHint')),
             ...preview.workspaces.map((w,i)=>h('div',{key:w.id,className:'dsh-am-import-issue'},
               w.registryTitle?h('b',null,w.registryTitle):null,
               h('div',{className:'dsh-am-meta'},fill(t('import.mapFor'),{path:w.label})),
               h('label',{htmlFor:`dsh-am-folder-${i}`},t('import.localFolder')),
               h('div',{className:'dsh-am-row'},h('input',{id:`dsh-am-folder-${i}`,className:'dsh-am-file',type:'text',placeholder:t('import.pathExample'),style:{flex:'1 1 210px'},value:mapping[w.id]||'',disabled:busy,onChange:e=>folder(w.id,e.target.value)}),
                 h('button',{type:'button',className:'dsh-am-btn',disabled:busy,onClick:()=>folder(w.id,w.label)},t('import.original'))))),
             !mappingDirty && (preview.relocated || preview.failed) ? h('p',null,fill(t('import.relocated'),{n:preview.relocated,f:preview.failed})) : null
           ) : null,
          preview.registrations?.length ? h('details',{className:'dsh-am-note'},h('summary',null,t('import.registry')),
             ...preview.registrations.map(r=>h('div',{key:r.id,style:{overflowWrap:'anywhere'}},r.title,' · ',t('import.registry.'+r.status),r.target?' · '+r.target:null,r.reason&&r.status==='blocked'?' · '+r.reason:null))) : null,
           dependencyChecklist(preview),
           preview.instructions?.length ? h('details',{className:'dsh-am-note'},h('summary',null,t('import.instructions')),h('p',null,t('import.instructionsHint')),
             ...preview.instructions.map(r=>h('div',{key:r.id,style:{overflowWrap:'anywhere'}},r.filename,' · ',r.source))) : null,
           h('details', { className: 'dsh-am-note' }, h('summary', null, t('import.noticeOther')), ...(preview.warnings || []).map((w, i) => h('div', { key: i, style: { overflowWrap: 'anywhere', marginTop: '4px' } }, w))),
          preview.schedules?.length ? h('details',{className:'dsh-am-note'},h('summary',null,t('import.schedules')),h('p',null,t('import.scheduleHint')),
             ...preview.schedules.map(s=>h('div',{className:'dsh-am-conflict',key:s.id},h('b',null,s.title),' · ',t('import.scheduleStatus.'+s.status),
               h('div',{style:{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}},s.zone,' · ',s.rule),
               h('div',{style:{overflowWrap:'anywhere'}},[t('import.scheduleTarget.'+s.target),s.cwd,s.sessionId,s.preset].filter(Boolean).join(' · ')),s.check?h('div',null,s.check):null))) : null,
           preview.guidance?.length ? h('details', { className:'dsh-am-note', open:true }, h('summary', null,t('import.memory')), h('ol', null,...preview.guidance.map((w,i)=>h('li',{key:i},w)))) : null,
           conflicts.length ? h('h3',null,t('import.conflicts')) : null,
          conflicts.length ? h('div',{className:'dsh-am-meta'},t('import.actionHelp')) : null,
          conflicts.length ? h('div', { className: 'dsh-am-row', style: { marginBottom: '8px' } },
            h('button', { type: 'button', className: 'dsh-am-btn dsh-am-btn-quiet', onClick: () => setChoices(Object.fromEntries(conflicts.map(c => [c.id, 'local']))) }, t('import.bulkLocal')),
          ) : null,
          conflicts.length ? conflicts.map(c => h('div', { className: 'dsh-am-conflict', key: c.id },
            h('div', { className: 'dsh-am-conflict-title' }, c.label || c.id),
            h('div', { className: 'dsh-am-action-col' }, h('b', null, t('import.action') + '：'),
              h('button', { type: 'button', className: 'dsh-am-choice', 'data-active': choices[c.id] !== 'incoming', 'data-value': 'local', 'aria-pressed': choices[c.id] !== 'incoming', onClick: () => setChoices(prev => ({ ...prev, [c.id]: 'local' })) }, t('import.keepLocal')),
              h('button', { type: 'button', className: 'dsh-am-choice', 'data-active': choices[c.id] === 'incoming', 'data-value': 'incoming', 'aria-pressed': choices[c.id] === 'incoming', onClick: () => setChoices(prev => ({ ...prev, [c.id]: 'incoming' })) }, t('import.useIncoming'))
            ),
            h('div', { className: 'dsh-am-values' },
              h('div', { className: 'dsh-am-value' }, h('b', null, t('import.keepLocal')), String(c.local)),
              h('div', { className: 'dsh-am-value' }, h('b', null, t('import.useIncoming')), String(c.incoming))
            )
           )) : null,
           ready ? h('div',{style:{marginTop:'12px'}},
             h(Checkbox,{checked:trust,onChange:e=>setTrust(e.target.checked),label:t('import.trust'),hint:t('import.trustHint')}),
             preview.hasPluginChanges?h(Checkbox,{checked:allowPlugins,onChange:e=>setAllowPlugins(e.target.checked),label:t('import.allowPlugins'),hint:t('import.pluginsHint')}):null,
              preview.memoryDb?.length ? h(Checkbox,{checked:includeDb,onChange:e=>setIncludeDb(e.target.checked),label:t('import.includeDb'),hint:t('import.includeDbHint')}):null
           ) : null
        ) : null,

        phase === 'done' && result ? h('div', null,
          h('div', { className: 'dsh-am-result' },
            h('h3', { style: { fontSize: '14px', margin: '0 0 8px' } }, t(!result.applied?'import.noWrites':result.issues?.length?'import.partial':'import.resultTitle')),
            h('div', null, fill(t('import.applied'), { n: result.applied }), ' · ', fill(t('import.skipped'), { n: result.skipped })),
            result.pausedSchedules ? h('div',{className:'dsh-am-note'},fill(t('import.pausedSchedules'),{n:result.pausedSchedules})) : null,
             result.restartRequired ? h('div', { className: 'dsh-am-note' }, t('import.restart')) : null,
            result.rollbackId ? h('div', { className: 'dsh-am-meta' }, fill(t('import.rollback'), { id: result.rollbackId })) : null,
            dependencyChecklist(result),
             ...issueRows(result.issues),
             ...(result.warnings || []).map((w,i)=>h('div',{className:'dsh-am-note',key:i},w))
           )
         ) : null,
         phase !== 'pick' ? Messages({items:messages,onDismiss:i=>setMessages(prev=>prev.filter((_,j)=>j!==i))}) : null
        ),
        phase === 'preview' ? h('div',{className:'dsh-am-import-footer'},
          mappingDirty?h('div',{className:'dsh-am-meta',role:'status'},t('import.pathDirty')):ready&&!trust?h('div',{className:'dsh-am-meta',role:'status'},t('import.needTrust')):null,
          h('div',{className:'dsh-am-row'},
            mappingDirty||!ready?h('button',{type:'button',className:'dsh-am-btn dsh-am-btn-primary',disabled:busy,onClick:refreshPreview},busy?t('import.checking'):t('import.recheck')):null,
            ready&&!mappingDirty?h('button',{type:'button',className:'dsh-am-btn dsh-am-btn-primary',disabled:busy||!trust,onClick:doApply},busy?t('import.applying'):t('import.apply')):null,
            h('button',{type:'button',className:'dsh-am-btn',disabled:busy,onClick:reset},t('import.closePreview')))) : null,
        phase === 'done' ? h('div',{className:'dsh-am-import-footer'},h('button',{type:'button',className:'dsh-am-btn',onClick:reset},t('import.again'))) : null
       );
    }

    function MigrationPage() {
      const api = useApi();
      const t = api.t;
      const [tab, setTab] = useState('export');
      const root = useRef(null);
      useEffect(() => {
        if (tab !== 'import' || !root.current) return;
        const element = root.current;
        const fit = () => element.style.setProperty('--dsh-am-import-height', `${Math.max(0, window.innerHeight - element.getBoundingClientRect().top)}px`);
        fit();
        window.addEventListener('resize', fit);
        return () => window.removeEventListener('resize', fit);
      }, [tab]);
      return h('div', { className: 'dsh-am-root', ref:root, 'data-import': tab === 'import' },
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
        h('div', { className:'dsh-am-import-host', hidden: tab !== 'import' },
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
