/**
 * dsh-patent-review — Client settings page.
 *
 * Registers `settings.section` (Settings dialog left nav + Plugins bundle
 * Configure entry). Reads/writes through the Host same-origin bridge
 * POST /api/patent-review. Credentials are write-only: the Host only returns
 * configured booleans, never key values.
 *
 * Zero UI-package imports: React from the browser module table, inline styles
 * using DSH `--dsw-alias-*` theme tokens only.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-patent-review',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback } = React;

    const API = '/api/patent-review';
    const ENTRY_ID = 'patent-review';

    const C = {
      text: 'var(--dsw-alias-label-primary)',
      sub: 'var(--dsw-alias-label-secondary)',
      bg: 'var(--dsw-alias-bg-base)',
      layer1: 'var(--dsw-alias-bg-layer-1)',
      layer2: 'var(--dsw-alias-bg-layer-2)',
      border: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      brand: 'var(--dsw-alias-brand-primary)',
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      err: 'var(--dsw-alias-state-error-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
    };

    const SOURCE_META = [
      { key: 'webSearch', label: '官方 web_search', desc: 'DSH 官方 web.search；当前 profile 无可用 provider 时返回 not_configured，可由主智能体先 web_search 再传 seed_hits', keys: [] },
      { key: 'googlePatents', label: 'Google Patents', desc: '免 key；XHR 检索 + 详情页解析；低频、限速、缓存、退避重试；非官方接口，可能 503/改版', keys: [] },
      { key: 'epoOps', label: 'EPO OPS', desc: '默认关；需 consumer key/secret；未配置返回 not_configured，不发请求', keys: ['consumerKey', 'consumerSecret'] },
      { key: 'uspto', label: 'USPTO', desc: '默认关；需 API key；未配置返回 not_configured，不发请求', keys: ['apiKey'] },
      { key: 'openAlex', label: 'OpenAlex（NPL 论文）', desc: '默认开；免 key（共享日额度），可选 key；401/429 时优雅降级', keys: ['apiKey'] },
      { key: 'localCn', label: '本地 CN 库（占位）', desc: '默认关；本地 CN 全量库未接入，返回 not_available，不联网', keys: [] },
    ];
    const KEY_LABELS = { consumerKey: 'Consumer key', consumerSecret: 'Consumer secret', apiKey: 'API key' };
    const EMPTY_CREDS = { epoOps: { consumerKey: '', consumerSecret: '' }, uspto: { apiKey: '' }, openAlex: { apiKey: '' }, proxy: { username: '', password: '' } };
    const PROXY_TEST_STATUS = {
      ok: { label: '代理链路正常', tone: C.ok },
      target_blocked: { label: '目标站点被限流/反爬（代理可达）', tone: C.warn },
      proxy_auth: { label: '代理认证失败', tone: C.err },
      proxy_unreachable: { label: '代理不可达', tone: C.err },
      no_proxy: { label: '当前直连（未发测试请求）', tone: C.idle },
      disabled: { label: 'strict：未测试（零外呼）', tone: C.idle },
    };

    const HEALTH = {
      ok: { label: '上次连通 ok', tone: C.ok },
      no_results: { label: '上次无命中', tone: C.ok },
      error: { label: '上次失败', tone: C.err },
      timeout: { label: '上次超时', tone: C.warn },
      not_configured: { label: '未配置', tone: C.warn },
      not_available: { label: '未接入', tone: C.idle },
      disabled: { label: '未启用', tone: C.idle },
      blocked: { label: '上次被限流/反爬', tone: C.warn },
    };

    function api(op, extra) {
      return fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ op: op }, extra || {})),
      }).then(function (res) {
        return res.json().catch(function () { return { ok: false, error: 'HTTP ' + res.status }; }).then(function (json) {
          if (!res.ok || json.ok === false) throw new Error((json && json.error) || ('HTTP ' + res.status));
          return json;
        });
      });
    }

    function pickForm(cfg) {
      const c = cfg || {};
      return {
        sources: Object.assign({ webSearch: true, googlePatents: true, epoOps: false, uspto: false, openAlex: true, localCn: false }, c.sources || {}),
        multiAgent: Object.assign({ enabled: true, maxAgents: 4, mode: 'bySource' }, c.multiAgent || {}),
        proxy: Object.assign({ mode: 'auto', url: '', noProxy: '' }, c.proxy || {}),
        searchDepth: c.searchDepth || 'standard',
        privacyMode: c.privacyMode || 'auto',
        concurrency: c.concurrency == null ? 3 : c.concurrency,
        timeoutMs: c.timeoutMs == null ? 20000 : c.timeoutMs,
        rateLimitMs: c.rateLimitMs == null ? 1200 : c.rateLimitMs,
        maxCandidates: c.maxCandidates == null ? 30 : c.maxCandidates,
        detailTopN: c.detailTopN == null ? 8 : c.detailTopN,
        reportDir: c.reportDir || '',
      };
    }

    function fmtAt(iso) {
      if (!iso) return '';
      try { return new Date(iso).toLocaleString(); } catch (e) { return String(iso); }
    }

    // ── primitives ──────────────────────────────────────────────────────
    function Pill(props) {
      return h('span', {
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 8px', borderRadius: 999,
          fontSize: 11, lineHeight: '18px', fontWeight: 500, whiteSpace: 'nowrap',
          color: props.tone || C.sub, border: '1px solid ' + (props.tone || C.border2), background: 'transparent',
        },
      }, props.children);
    }

    function Notice(props) {
      const color = props.tone === 'error' ? C.err : props.tone === 'success' ? C.ok : props.tone === 'warn' ? C.warn : C.brand;
      return h('div', {
        role: 'status',
        style: {
          display: 'flex', alignItems: 'flex-start', gap: 8, padding: '10px 12px', marginBottom: 14,
          borderLeft: '3px solid ' + color, background: C.layer2, borderRadius: 8, color: C.text, fontSize: 12.5,
        },
      },
        h('div', { style: { flex: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, props.children),
        props.onClose ? h('button', {
          type: 'button', onClick: props.onClose, 'aria-label': '关闭提示',
          style: { border: 'none', background: 'transparent', color: C.sub, cursor: 'pointer', fontSize: 15, lineHeight: 1, padding: '0 2px' },
        }, '×') : null
      );
    }

    function Card(props) {
      return h('section', {
        style: {
          border: '1px solid ' + C.border, borderRadius: 12, background: C.layer1,
          padding: '16px 18px', marginBottom: 14,
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, marginBottom: 4 } },
          h('div', { style: { fontSize: 14, fontWeight: 600, color: C.text } }, props.title),
          props.right || null
        ),
        props.desc ? h('div', { style: { fontSize: 12, color: C.sub, marginBottom: 10 } }, props.desc) : h('div', { style: { height: 8 } }),
        props.children
      );
    }

    function Switch(props) {
      const checked = !!props.checked;
      return h('button', {
        type: 'button', role: 'switch', 'aria-checked': checked, 'aria-label': props.label || '开关',
        disabled: !!props.disabled,
        onClick: function () { if (!props.disabled) props.onChange(!checked); },
        style: {
          position: 'relative', width: 38, height: 22, flex: '0 0 auto', borderRadius: 999, cursor: props.disabled ? 'not-allowed' : 'pointer',
          border: '1px solid ' + (checked ? C.brand : C.border2), background: checked ? C.brand : C.layer2,
          transition: 'background .15s, border-color .15s', padding: 0, opacity: props.disabled ? 0.6 : 1,
        },
      }, h('span', {
        style: {
          position: 'absolute', top: 2, left: 2, width: 16, height: 16, borderRadius: '50%',
          background: checked ? '#fff' : C.sub, transform: checked ? 'translateX(16px)' : 'none', transition: 'transform .15s',
        },
      }));
    }

    function Row(props) {
      return h('div', {
        style: {
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16,
          padding: '8px 0', borderTop: props.first ? 'none' : '1px solid ' + C.border,
        },
      },
        h('div', { style: { minWidth: 0, flex: 1 } },
          h('div', { style: { fontSize: 13, fontWeight: 500, color: C.text, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, props.label, props.badges || null),
          props.hint ? h('div', { style: { fontSize: 12, color: C.sub, marginTop: 2, lineHeight: 1.5 } }, props.hint) : null
        ),
        h('div', { style: { flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: 8 } }, props.children)
      );
    }

    const inputStyle = {
      boxSizing: 'border-box', height: 30, padding: '0 8px', borderRadius: 7, border: '1px solid ' + C.border2,
      background: C.layer2, color: C.text, fontSize: 12.5, outline: 'none', fontFamily: 'inherit',
    };

    function NumberInput(props) {
      return h('input', {
        type: 'number', value: props.value, min: props.min, max: props.max, step: props.step || 1,
        disabled: !!props.disabled,
        onChange: function (e) { props.onChange(e.target.value === '' ? '' : Number(e.target.value)); },
        style: Object.assign({}, inputStyle, { width: props.width || 96, textAlign: 'right' }),
      });
    }

    function TextInput(props) {
      return h('input', {
        type: props.type || 'text', value: props.value, placeholder: props.placeholder || '', disabled: !!props.disabled,
        autoComplete: props.autoComplete || 'off', spellCheck: false,
        onChange: function (e) { props.onChange(e.target.value); },
        style: Object.assign({}, inputStyle, { width: props.width || 280 }),
      });
    }

    function Select(props) {
      return h('select', {
        value: props.value, disabled: !!props.disabled,
        onChange: function (e) { props.onChange(e.target.value); },
        style: Object.assign({}, inputStyle, { width: props.width || 132, paddingRight: 4 }),
      }, (props.options || []).map(function (o) { return h('option', { key: o.value, value: o.value }, o.label); }));
    }

    function Button(props) {
      const primary = props.primary;
      return h('button', {
        type: 'button', disabled: !!props.disabled, onClick: props.onClick,
        style: {
          height: 32, padding: '0 14px', borderRadius: 8, cursor: props.disabled ? 'not-allowed' : 'pointer',
          border: '1px solid ' + (primary ? C.brand : C.border2), background: primary ? C.brand : C.layer2,
          color: primary ? '#fff' : C.text, fontSize: 12.5, fontWeight: primary ? 600 : 500, opacity: props.disabled ? 0.55 : 1,
          fontFamily: 'inherit', whiteSpace: 'nowrap',
        },
      }, props.children);
    }

    function SourceRow(props) {
      const m = props.meta;
      const s = (props.state.sources || {})[m.key] || { enabled: false, configured: false, note: '' };
      const health = (props.state.sourceHealth || {})[m.key];
      const hl = health ? HEALTH[health.status] || { label: '上次 ' + health.status, tone: C.sub } : null;
      const savedOn = !!s.enabled;
      return h('div', { style: { padding: '10px 0', borderTop: props.first ? 'none' : '1px solid ' + C.border } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 12 } },
          h(Switch, { checked: !!props.form.sources[m.key], label: m.label + ' 开关', onChange: function (v) { props.onToggleSource(m.key, v); } }),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h('span', { style: { fontSize: 13, fontWeight: 500, color: C.text } }, m.label),
              h(Pill, { tone: savedOn ? C.ok : C.idle }, savedOn ? '已启用' : '已禁用'),
              h(Pill, { tone: s.configured ? C.ok : C.warn }, s.configured ? '已配置' : (m.key === 'localCn' ? '未接入' : '未配置 key')),
              hl ? h(Pill, { tone: hl.tone }, hl.label + (health.at ? ' · ' + fmtAt(health.at) : '')) : null
            ),
            h('div', { style: { fontSize: 12, color: C.sub, marginTop: 2 } }, m.desc)
          ),
          h(Button, { onClick: function () { props.onTest(m.key); }, disabled: !!props.testing }, props.testing === m.key ? '测试中…' : '测试连接')
        ),
        m.keys.length ? h('div', { style: { marginTop: 8, marginLeft: 50, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
          m.keys.map(function (field) {
            const grp = m.key;
            const fromFile = !!(props.state.credentials && props.state.credentials[grp] && props.state.credentials[grp].fromFile);
            return h('label', { key: field, style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: C.sub } },
              KEY_LABELS[field] || field,
              h(TextInput, {
                type: 'password', autoComplete: 'new-password', value: (props.creds[grp] && props.creds[grp][field]) || '',
                placeholder: fromFile ? '已配置（留空保持）' : '未配置（输入后点保存）', width: 200,
                onChange: function (v) { props.onCred(grp, field, v); },
              })
            );
          }),
          (props.state.credentials && props.state.credentials[m.key] && props.state.credentials[m.key].fromFile)
            ? h(Button, { onClick: function () { props.onClearCred(m.key); }, disabled: !!props.busy }, '清除已存凭据')
            : null
        ) : null
      );
    }

    // ── page ────────────────────────────────────────────────────────────
    function PatentReviewSettingsPage() {
      const [state, setState] = useState(null);
      const [form, setForm] = useState(null);
      const [creds, setCreds] = useState(JSON.parse(JSON.stringify(EMPTY_CREDS)));
      const [busy, setBusy] = useState('');
      const [testing, setTesting] = useState('');
      const [proxyTest, setProxyTest] = useState(null);
      const [proxyTesting, setProxyTesting] = useState(false);
      const [notice, setNotice] = useState(null);
      const [error, setError] = useState('');

      const applyState = useCallback(function (json) {
        setState(json);
        setForm(pickForm(json.config));
        setCreds(JSON.parse(JSON.stringify(EMPTY_CREDS)));
      }, []);

      const load = useCallback(function () {
        setError('');
        api('state').then(applyState).catch(function (e) { setError('读取配置失败：' + e.message); });
      }, [applyState]);

      useEffect(function () { load(); }, [load]);

      function patchForm(key, value) { setForm(function (f) { return Object.assign({}, f, { [key]: value }); }); }
      function toggleSource(key, value) { setForm(function (f) { return Object.assign({}, f, { sources: Object.assign({}, f.sources, { [key]: value }) }); }); }
      function patchMulti(key, value) { setForm(function (f) { return Object.assign({}, f, { multiAgent: Object.assign({}, f.multiAgent, { [key]: value }) }); }); }
      function patchProxy(key, value) { setForm(function (f) { return Object.assign({}, f, { proxy: Object.assign({}, f.proxy, { [key]: value }) }); }); }
      function cred(grp, field, value) { setCreds(function (c) { const n = JSON.parse(JSON.stringify(c)); n[grp][field] = value; return n; }); }

      function buildCredentials() {
        const out = {};
        ['epoOps', 'uspto', 'openAlex', 'proxy'].forEach(function (grp) {
          const fields = {};
          Object.keys(creds[grp] || {}).forEach(function (f) { if (String(creds[grp][f] || '').trim()) fields[f] = String(creds[grp][f]).trim(); });
          if (Object.keys(fields).length) out[grp] = fields;
        });
        return out;
      }

      function save() {
        if (!form) return;
        const proxy = form.proxy || { mode: 'auto', url: '', noProxy: '' };
        const proxyUrl = String(proxy.url || '').trim();
        const proxyNo = String(proxy.noProxy || '').trim();
        if (proxy.mode === 'manual' && !proxyUrl) { setNotice({ tone: 'error', text: '保存失败：手动模式需填写代理地址（或改用自动/关闭）' }); return; }
        if (proxyUrl && !/^https?:\/\//i.test(proxyUrl)) { setNotice({ tone: 'error', text: '保存失败：代理地址仅支持 http:// 或 https://（不支持 SOCKS）' }); return; }
        if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(proxyUrl) || /^[^/]*@/.test(proxyUrl)) { setNotice({ tone: 'error', text: '保存失败：代理地址不能内嵌用户名/密码，请填到代理用户名/密码输入框' }); return; }
        if (proxyNo.length > 500) { setNotice({ tone: 'error', text: '保存失败：不走代理列表过长（上限 500 字符）' }); return; }
        const patch = {
          sources: form.sources,
          multiAgent: { enabled: !!form.multiAgent.enabled, maxAgents: Number(form.multiAgent.maxAgents) || 4, mode: form.multiAgent.mode || 'bySource' },
          proxy: { mode: proxy.mode || 'auto', url: proxyUrl, noProxy: proxyNo },
          searchDepth: form.searchDepth,
          privacyMode: form.privacyMode,
          concurrency: Number(form.concurrency),
          timeoutMs: Number(form.timeoutMs),
          rateLimitMs: Number(form.rateLimitMs),
          maxCandidates: Number(form.maxCandidates),
          detailTopN: Number(form.detailTopN),
          reportDir: String(form.reportDir || '').trim(),
        };
        const credentials = buildCredentials();
        setBusy('save'); setNotice(null);
        api('save', { patch: patch, credentials: credentials }).then(function (json) {
          applyState(json);
          setNotice({ tone: 'success', text: '已保存并热更新（无需重启）。' + (Object.keys(credentials).length ? ' 凭据已写入本机 credentials.json，不回显。' : '') });
        }).catch(function (e) {
          setNotice({ tone: 'error', text: '保存失败：' + e.message });
        }).finally(function () { setBusy(''); });
      }

      function reset() {
        setBusy('reset'); setNotice(null);
        api('reset').then(function (json) {
          applyState(json);
          setNotice({ tone: 'success', text: '已恢复默认配置（凭据文件保留，可单独清除）。' });
        }).catch(function (e) { setNotice({ tone: 'error', text: '恢复默认失败：' + e.message }); }).finally(function () { setBusy(''); });
      }

      function clearCred(group) {
        setBusy('clear'); setNotice(null);
        api('save', { patch: {}, clearCredentials: [group] }).then(function (json) {
          applyState(json);
          setNotice({ tone: 'success', text: '已清除 ' + group + ' 的已存凭据。' });
        }).catch(function (e) { setNotice({ tone: 'error', text: '清除失败：' + e.message }); }).finally(function () { setBusy(''); });
      }

      function runTest(source) {
        const key = source || 'all';
        setTesting(key); setNotice(null);
        api('test', source ? { source: source } : {}).then(function (json) {
          applyState(json);
          const tested = json.tested || {};
          const text = Object.keys(tested).map(function (k) {
            const r = tested[k];
            return k + '：' + r.status + (r.hits !== undefined ? '（命中 ' + r.hits + '）' : '') + (r.note ? ' — ' + r.note : '');
          }).join('\n');
          setNotice({ tone: 'info', text: '连接测试完成（' + fmtAt(json.testedAt) + '）：\n' + (text || '无结果') });
        }).catch(function (e) { setNotice({ tone: 'error', text: '测试失败：' + e.message }); }).finally(function () { setTesting(''); });
      }

      function runProxyTest() {
        setProxyTesting(true); setNotice(null);
        api('testProxy').then(function (json) {
          applyState(json);
          setProxyTest(json.proxyTest || null);
        }).catch(function (e) { setNotice({ tone: 'error', text: '代理测试失败：' + e.message }); }).finally(function () { setProxyTesting(false); });
      }

      if (error) {
        return h('div', { style: { padding: 24, color: C.text, background: C.bg, minHeight: '100%' } },
          h(Notice, { tone: 'error' }, error + '（请确认插件 Host 已加载；设置桥 /api/patent-review 可用）'),
          h(Button, { onClick: load }, '重试')
        );
      }
      if (!state || !form) {
        return h('div', { style: { padding: 24, color: C.sub, background: C.bg, minHeight: '100%', fontSize: 13 } }, '正在读取专利审查设置…');
      }

      const paths = state.paths || {};
      return h('div', { style: { padding: '20px 24px 32px', maxWidth: 920, margin: '0 auto', color: C.text, background: C.bg, minHeight: '100%', fontFamily: 'inherit', fontSize: 13, lineHeight: 1.6 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 4, flexWrap: 'wrap' } },
          h('div', { style: { fontSize: 18, fontWeight: 600 } }, '专利审查助手设置'),
          h(Pill, { tone: C.brand }, 'v' + (state.version || '0.1.2')),
          h(Pill, { tone: C.idle }, '@local/dsh-patent-review')
        ),
        h('div', { style: { fontSize: 12.5, color: C.sub, marginBottom: 14, lineHeight: 1.6 } },
          '向智能体发送待审专利文件后，自动解析、多源检索对比文件、逐特征对照并输出 A–G 审查辅助报告草稿。检索结果仅供审查辅助草稿，不构成法律结论；未公开/草稿默认严格本地（零外网）。'),
        notice ? h(Notice, { tone: notice.tone, onClose: function () { setNotice(null); } }, notice.text) : null,
        error ? h(Notice, { tone: 'error', onClose: function () { setError(''); } }, error) : null,

        h(Card, {
          title: '搜索源',
          desc: '每个源可单独开关；关闭的源绝不会发 HTTP 请求。凭据只写不回显（保存到本机 ~/.dsh/patent-review/credentials.json，或使用环境变量）。',
          right: h(Button, { onClick: function () { runTest(null); }, disabled: testing !== '' || busy !== '' }, testing === 'all' ? '测试中…' : '测试全部源'),
        },
          SOURCE_META.map(function (m, i) {
            return h(SourceRow, {
              key: m.key, meta: m, first: i === 0, state: state, form: form, creds: creds,
              testing: testing, busy: busy,
              onToggleSource: toggleSource, onCred: cred, onClearCred: clearCred, onTest: runTest,
            });
          })
        ),

        h(Card, {
          title: '网络代理',
          desc: '可选：通过本机 HTTP(S) 代理访问检索源。自动=先读环境变量 HTTPS_PROXY/HTTP_PROXY/ALL_PROXY，再读 Windows 系统代理，直连兜底（PAC 自动配置脚本不支持，会提示而不直连）；关闭=始终直连。localhost/127.0.0.0/8/::1 始终不走代理。此设置只影响本插件的外呼请求。',
          right: h(Button, { onClick: runProxyTest, disabled: proxyTesting || busy !== '' || testing !== '' }, proxyTesting ? '测试中…' : '测试代理'),
        },
          h(Row, { first: true, label: '代理模式', hint: 'auto=自动（环境变量 → Windows 系统代理 → 直连）；manual=手动地址；off=关闭（直连）' },
            h(Select, {
              value: (form.proxy && form.proxy.mode) || 'auto',
              onChange: function (v) { patchProxy('mode', v); },
              options: [{ value: 'auto', label: '自动 auto' }, { value: 'manual', label: '手动 manual' }, { value: 'off', label: '关闭 off' }],
              width: 150,
            })
          ),
          h(Row, { label: '手动代理地址', hint: '仅 http:// 或 https://；例 http://127.0.0.1:10808；不支持 SOCKS，也不要在地址里写用户名/密码' },
            h(TextInput, {
              value: (form.proxy && form.proxy.url) || '',
              placeholder: 'http://127.0.0.1:10808', width: 320,
              onChange: function (v) { patchProxy('url', v); },
            })
          ),
          h(Row, { label: '不走代理', hint: '逗号或分号分隔；支持精确主机、后缀（如 .corp.local）、通配符 * 与 :端口；localhost/127.0.0.0/8/::1 始终不走代理' },
            h(TextInput, {
              value: (form.proxy && form.proxy.noProxy) || '',
              placeholder: 'localhost,127.0.0.1,.corp.local', width: 320,
              onChange: function (v) { patchProxy('noProxy', v); },
            })
          ),
          h(Row, {
            label: '代理认证（可选）',
            badges: h(Pill, { tone: (state.credentials && state.credentials.proxy && state.credentials.proxy.configured) ? C.ok : C.idle },
              (state.credentials && state.credentials.proxy && state.credentials.proxy.configured) ? '已配置（只写不回显）' : '未配置'),
            hint: '仅写入本机 credentials.json，不回显；留空保持原值；清除请用下方按钮。',
          },
            h(TextInput, { type: 'password', autoComplete: 'new-password', value: creds.proxy.username, placeholder: '代理用户名', width: 150, onChange: function (v) { cred('proxy', 'username', v); } }),
            h(TextInput, { type: 'password', autoComplete: 'new-password', value: creds.proxy.password, placeholder: '代理密码', width: 150, onChange: function (v) { cred('proxy', 'password', v); } }),
            ((state.credentials && state.credentials.proxy && (state.credentials.proxy.fromFile || state.credentials.proxy.configured)))
              ? h(Button, { onClick: function () { clearCred('proxy'); }, disabled: busy !== '' || proxyTesting }, '清除代理凭据')
              : null
          ),
          (function () {
            const r = (state.proxy && state.proxy.resolved) || null;
            let text = '';
            if (r && r.via && r.via !== 'unresolved') {
              text = '当前路由：' + r.via + (r.proxyHost ? ' ' + r.proxyHost : '') + (r.source ? '（' + r.source + '）' : '') + (r.error && r.error.message ? ' — ' + r.error.message : '');
            } else {
              text = '当前路由：尚未解析（首次外呼或点「测试代理」后显示；auto 在真正外呼时才读取环境变量/系统代理）';
            }
            return h('div', { style: { fontSize: 12, color: C.sub, marginTop: 8, lineHeight: 1.6, wordBreak: 'break-word' } }, text);
          })(),
          proxyTest ? (function () {
            const meta = PROXY_TEST_STATUS[proxyTest.status] || { label: proxyTest.status || 'unknown', tone: C.sub };
            const parts = [
              h(Pill, { key: 'st', tone: meta.tone }, meta.label),
              proxyTest.status ? h('span', { key: 'raw', style: { fontSize: 11.5, color: C.sub, marginLeft: 6 } }, '[' + proxyTest.status + ']') : null,
              proxyTest.httpStatus ? h('span', { key: 'http', style: { marginLeft: 8 } }, 'HTTP ' + proxyTest.httpStatus) : null,
              proxyTest.via ? h('span', { key: 'via', style: { marginLeft: 8 } }, 'via=' + proxyTest.via + (proxyTest.proxyHost ? ' proxy=' + proxyTest.proxyHost : '')) : null,
              proxyTest.requests !== undefined ? h('span', { key: 'req', style: { marginLeft: 8 } }, '请求 ' + proxyTest.requests + ' 次') : null,
              proxyTest.errorCode ? h('span', { key: 'code', style: { marginLeft: 8, color: C.err } }, proxyTest.errorCode) : null,
              (proxyTest.proxy && proxyTest.proxy.url) ? h('span', { key: 'purl', style: { marginLeft: 8 } }, '代理 ' + proxyTest.proxy.mode + ' ' + proxyTest.proxy.url) : null,
              proxyTest.durationMs !== undefined ? h('span', { key: 'dur', style: { marginLeft: 8 } }, proxyTest.durationMs + 'ms') : null,
            ].filter(Boolean);
            return h('div', { style: { marginTop: 10, padding: '8px 10px', borderRadius: 8, background: C.layer2, border: '1px solid ' + C.border, fontSize: 12.5 } },
              h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4 } }, parts),
              proxyTest.note ? h('div', { style: { marginTop: 4, color: C.text, wordBreak: 'break-word' } }, proxyTest.note) : null,
              proxyTest.hint ? h('div', { style: { marginTop: 4, color: C.warn, wordBreak: 'break-word' } }, '提示：' + proxyTest.hint) : null
            );
          })() : null
        ),

        h(Card, { title: '多子智能体并行', desc: '默认开：当已启用且已配置的源 ≥ 2 且检索深度不是「快速」时，主智能体按源派 2–4 个子智能体分工检索并回传 seed_hits，主智能体汇总后调用 patent_review；子智能体只做一路、不派孙。插件内部并发扇出作为保底。' },
          h(Row, { first: true, label: '启用多子智能体并行', badges: h(Pill, { tone: form.multiAgent.enabled ? C.ok : C.idle }, form.multiAgent.enabled ? '开' : '关'), hint: '关闭后仅由插件内部并发检索（仍会并发查询各启用源）' },
            h(Switch, { checked: !!form.multiAgent.enabled, label: '多子智能体并行', onChange: function (v) { patchMulti('enabled', v); } })
          ),
          h(Row, { label: '最多子智能体数', hint: '按源分工：googlePatents / webSearch / openAlex / epoOps（仅已配置）等；关闭或未配置的源不分配' },
            h(Select, { value: String(form.multiAgent.maxAgents), onChange: function (v) { patchMulti('maxAgents', Number(v)); }, options: [{ value: '2', label: '2 个' }, { value: '3', label: '3 个' }, { value: '4', label: '4 个' }], width: 100 })
          ),
          h(Row, { label: '分工模式', hint: '当前仅支持 bySource（按检索源分工）', badges: h(Pill, { tone: C.idle }, 'bySource') }, null)
        ),

        h(Card, { title: '检索与隐私', desc: '检索深度决定每源使用的检索式数量（快速 1–2 组；标准 2–3 组；深入全部）；隐私模式 auto 下无公开号/草稿/公开日晚于今天会自动 strict。' },
          h(Row, { first: true, label: '检索深度', hint: 'fast=快速；standard=标准（默认）；deep=深入（更多检索式，可能更慢）' },
            h(Select, { value: form.searchDepth, onChange: function (v) { patchForm('searchDepth', v); }, options: [{ value: 'fast', label: '快速 fast' }, { value: 'standard', label: '标准 standard' }, { value: 'deep', label: '深入 deep' }], width: 150 })
          ),
          h(Row, { label: '隐私模式', hint: 'auto=自动（推荐）；strict=始终本地零外网；standard=已公开标准检索（仅用户明确确认已公开时）' },
            h(Select, { value: form.privacyMode, onChange: function (v) { patchForm('privacyMode', v); }, options: [{ value: 'auto', label: '自动 auto' }, { value: 'strict', label: '严格 strict' }, { value: 'standard', label: '标准 standard' }], width: 150 })
          ),
          h(Row, { label: '并发源数', hint: '同时查询的源数量（1–8）' }, h(NumberInput, { value: form.concurrency, min: 1, max: 8, onChange: function (v) { patchForm('concurrency', v); } })),
          h(Row, { label: '单次请求超时（ms）', hint: '每个 HTTP 请求的超时；3000–120000' }, h(NumberInput, { value: form.timeoutMs, min: 3000, max: 120000, step: 1000, width: 110, onChange: function (v) { patchForm('timeoutMs', v); } })),
          h(Row, { label: 'Google Patents 最小间隔（ms）', hint: '低频限速，避免触发 503/反爬；建议 ≥ 1000（0–10000）' }, h(NumberInput, { value: form.rateLimitMs, min: 0, max: 10000, step: 100, width: 110, onChange: function (v) { patchForm('rateLimitMs', v); } }))
        ),

        h(Card, { title: '报告与候选', desc: '报告默认写入 ~/.dsh/patent-review/reports/<case>-<时间>-<id>/；留空报告目录则使用默认位置。修改后点保存立即生效。' },
          h(Row, { first: true, label: '报告输出目录', hint: '留空 = 默认 ' + (paths.reportsDir || '~/.dsh/patent-review/reports') + '；也可填绝对路径' },
            h(TextInput, { value: form.reportDir, placeholder: '留空使用默认目录', width: 320, onChange: function (v) { patchForm('reportDir', v); } })
          ),
          h(Row, { label: '候选输出上限', hint: '按得分排序输出的合格现有技术候选数（5–100，默认 30）' }, h(NumberInput, { value: form.maxCandidates, min: 5, max: 100, onChange: function (v) { patchForm('maxCandidates', v); } })),
          h(Row, { label: '详情对照 Top N', hint: '对前 N 篇候选抓取详情/全文做逐字证据对照（0–10，默认 8）；抓不到原文的候选标「未核验」' }, h(NumberInput, { value: form.detailTopN, min: 0, max: 10, onChange: function (v) { patchForm('detailTopN', v); } })),
          h(Row, { label: '数据目录（只读）', hint: '配置文件 config.json、凭据 credentials.json、缓存 cache/、报告 reports/ 均在此目录下；可用环境变量 DSH_PATENT_REVIEW_DIR 覆盖' },
            h('span', { style: { fontSize: 12, color: C.sub, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', wordBreak: 'break-all', maxWidth: 420, textAlign: 'right' } }, paths.dataDir || '~/.dsh/patent-review')
          )
        ),

        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 4 } },
          h(Button, { primary: true, onClick: save, disabled: busy !== '' || testing !== '' }, busy === 'save' ? '保存中…' : '保存'),
          h(Button, { onClick: load, disabled: busy !== '' || testing !== '' }, '刷新'),
          h(Button, { onClick: reset, disabled: busy !== '' || testing !== '' }, busy === 'reset' ? '恢复中…' : '恢复默认'),
          h('span', { style: { fontSize: 11.5, color: C.sub, marginLeft: 4 } }, '保存即热更新，无需重启 DSH；恢复默认不会删除已存凭据。')
        ),

        h('div', { style: { marginTop: 16, fontSize: 11.5, color: C.sub, lineHeight: 1.7 } },
          h('div', null, '本页与 /patent config 命令、patent_config 工具读写同一份配置；也可直接编辑 ~/.dsh/patent-review/config.json（非敏感项）。'),
          h('div', null, '凭据也可用环境变量：EPO_OPS_KEY / EPO_OPS_SECRET、USPTO_API_KEY、OPENALEX_KEY。插件不读取系统其它凭据（代理设置仅用本页保存的代理凭据/系统代理地址，不读取其它密码）。'),
          h('div', null, '未公开申请建议用 /patent review <path> --offline（不经过模型）；普通会话 strict 仅保证插件零外网，主模型仍可能看到附件内容/工具摘要。'),
          h('div', null, '数据源限制：Google Patents 为非官方网页接口，可能 503/限流/改版；localCn 仅占位；法律状态以 CNIPA 官方为准。报告仅供审查辅助草稿，不构成法律结论。')
        )
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register({
            name: 'settings.section',
            id: ENTRY_ID,
            order: 60,
            label: function () { return '专利审查设置'; },
          }, PatentReviewSettingsPage);
        });
      },
    };
  },
});
