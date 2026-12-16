// ==UserScript==
// @name         Go! Sipal - Cronograma no MS Project
// @namespace    go.sipal.com.br
// @version      1.3.0
// @description  Abre o cronograma no MS Project e importa as edições, com revisão antes de gravar
// @match        https://go.sipal.com.br/*
// @grant        GM_xmlhttpRequest
// @connect      localhost
// @noframes
// @updateURL    https://raw.githubusercontent.com/luisrigoni/gosipal-msproject-sync/main/gosipal-cronograma-msproject.user.js
// @downloadURL  https://raw.githubusercontent.com/luisrigoni/gosipal-msproject-sync/main/gosipal-cronograma-msproject.user.js
// ==/UserScript==
(function () {
  'use strict';
  const F_UID = '188743731';    // Texto1
  const F_STATUS = '188743734'; // Texto2
  const ST = { not_started: 'Não iniciada', in_progress: 'Em andamento', delayed: 'Atrasada', completed: 'Concluída' };
  const LABEL = { name: 'Nome', startDate: 'Início', endDate: 'Término', progress: 'Avanço %', status: 'Status',
    predecessors: 'Predecessoras', responsibleId: 'Responsável', notes: 'Notas' };

  // Sync App (ClickOnce, residente na bandeja do Windows, escuta só em localhost)
  const APP_PROTOCOL = '1.1.0'; // versão do protocolo; o /ping do app precisa devolver exatamente este valor
  const HELPER = 'http://localhost:8765';
  const INSTALL_URL = 'https://luisrigoni.github.io/gosipal-msproject-sync/GoSipalSync.application';

  /* ---------- utilidades ---------- */
  const esc = s => String(s ?? '').replace(/[^\t\n\r \u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const day = s => {
    const d = String(s || '').slice(0, 10);
    const y = Number(d.slice(0, 4));
    return /^\d{4}-\d\d-\d\d$/.test(d) && y >= 1984 && y <= 2149 ? d : '';
  };
  const bizDays = (a, b) => {
    if (!day(a) || !day(b) || b < a) return 0;
    let n = 0;
    for (let t = Date.parse(a), e = Date.parse(b); t <= e; t += 864e5) {
      const w = new Date(t).getUTCDay();
      if (w && w < 6) n++;
    }
    return n;
  };
  const br = d => d ? d.split('-').reverse().join('/') : '—';
  const predList = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);
  const resName = (s, all) => {
    const dup = all.filter(o => o.name === s.name).length > 1;
    return (dup ? `${s.name} (${s.roleName || s._id.slice(-4)})` : s.name).replace(/[\[\],;]/g, ' ').trim();
  };

  /* ---------- Go! Sipal -> XML do MS Project ---------- */
  function buildXml(code, tasks, people) {
    const levelBase = Math.min(...tasks.map(t => Number(t.level ?? 1)), 99);
    const xuid = new Map(tasks.map((t, i) => [String(t.uid), i + 1]));
    const ruid = new Map(people.map((p, i) => [String(p._id), i + 1]));
    const tag = (n, v) => `<${n}>${esc(v)}</${n}>`;
    const rows = tasks.map((t, i) => {
      const level = Number(t.level ?? 1) - levelBase + 1;
      const s = day(t.startDate), e = day(t.endDate);
      const mile = !t.isGroup && Number(t.duration) === 0 && s && s === e;
      const start = s ? `${s}T08:00:00` : '';
      const finish = e ? `${e}T${mile ? '08' : '17'}:00:00` : '';
      const dur = `PT${(mile ? 0 : Number(t.duration) || bizDays(s, e)) * 8}H0M0S`;
      let x = tag('UID', i + 1) + tag('ID', i + 1) + tag('Name', t.name) + tag('Active', 1) +
        tag('Manual', t.isGroup ? 0 : 1) + tag('IsNull', 0) + tag('OutlineLevel', level);
      if (start) x += tag('Start', start);
      if (finish) x += tag('Finish', finish);
      if (!t.isGroup && s && e) x += tag('Duration', dur);
      if (!t.isGroup) {
        if (start) x += tag('ManualStart', start);
        if (finish) x += tag('ManualFinish', finish);
        if (s && e) x += tag('ManualDuration', dur);
      }
      x += tag('DurationFormat', 7) + tag('Milestone', mile ? 1 : 0) + tag('Summary', t.isGroup ? 1 : 0);
      if (!t.isGroup) x += tag('PercentComplete', Math.round(Number(t.progress) || 0));
      if (t.notes) x += tag('Notes', t.notes);
      for (const p of predList(t.predecessors)) {
        if (xuid.has(p)) x += `<PredecessorLink>${tag('PredecessorUID', xuid.get(p))}<Type>1</Type></PredecessorLink>`;
      }
      x += `<ExtendedAttribute>${tag('FieldID', F_UID)}${tag('Value', t.uid)}</ExtendedAttribute>`;
      x += `<ExtendedAttribute>${tag('FieldID', F_STATUS)}${tag('Value', ST[t.status] || '')}</ExtendedAttribute>`;
      return `<Task>${x}</Task>`;
    }).join('\n');
    const weekDays = [1, 2, 3, 4, 5, 6, 7].map(d => {
      const work = d > 1 && d < 7;
      return `<WeekDay><DayType>${d}</DayType><DayWorking>${work ? 1 : 0}</DayWorking>${work ?
        '<WorkingTimes><WorkingTime><FromTime>08:00:00</FromTime><ToTime>12:00:00</ToTime></WorkingTime><WorkingTime><FromTime>13:00:00</FromTime><ToTime>17:00:00</ToTime></WorkingTime></WorkingTimes>' : ''}</WeekDay>`;
    }).join('');
    const resources = people.map((p, i) =>
      `<Resource>${tag('UID', i + 1)}${tag('ID', i + 1)}${tag('Name', resName(p, people))}<Type>1</Type></Resource>`).join('\n');
    let a = 0;
    const assigns = tasks.map((t, i) => !t.isGroup && ruid.has(String(t.responsibleId)) ?
      `<Assignment>${tag('UID', ++a)}${tag('TaskUID', i + 1)}${tag('ResourceUID', ruid.get(String(t.responsibleId)))}<Units>1</Units></Assignment>` : '').join('');
    const first = tasks.map(t => day(t.startDate)).filter(Boolean).sort()[0] || new Date().toISOString().slice(0, 10);
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Project xmlns="http://schemas.microsoft.com/project">
<SaveVersion>14</SaveVersion>${tag('Title', code)}<ScheduleFromStart>1</ScheduleFromStart><StartDate>${first}T08:00:00</StartDate>
<CalendarUID>1</CalendarUID><DefaultStartTime>08:00:00</DefaultStartTime><DefaultFinishTime>17:00:00</DefaultFinishTime>
<MinutesPerDay>480</MinutesPerDay><MinutesPerWeek>2400</MinutesPerWeek><DaysPerMonth>20</DaysPerMonth><NewTasksAreManual>1</NewTasksAreManual>
<ExtendedAttributes><ExtendedAttribute><FieldID>${F_UID}</FieldID><FieldName>Text1</FieldName><Alias>ID GoSipal</Alias></ExtendedAttribute><ExtendedAttribute><FieldID>${F_STATUS}</FieldID><FieldName>Text2</FieldName><Alias>Status GoSipal</Alias></ExtendedAttribute></ExtendedAttributes>
<Calendars><Calendar><UID>1</UID><Name>Padrão</Name><IsBaseCalendar>1</IsBaseCalendar><WeekDays>${weekDays}</WeekDays></Calendar></Calendars>
<Tasks>
${rows}
</Tasks>
<Resources>
${resources}
</Resources>
<Assignments>${assigns}</Assignments>
</Project>`;
    return { xml, levelBase };
  }

  /* ---------- XML -> modelo neutro ---------- */
  function parseXml(text) {
    const doc = new DOMParser().parseFromString(text.replace(/^\uFEFF/, ''), 'application/xml');
    if (doc.getElementsByTagName('parsererror').length || doc.documentElement.localName !== 'Project') {
      throw new Error('Arquivo não é um XML do MS Project.');
    }
    const kids = (el, n) => el ? Array.from(el.childNodes).filter(c => c.localName === n) : [];
    const one = (el, n) => kids(el, n)[0];
    const val = (el, n) => one(el, n)?.textContent ?? '';
    const list = (group, n) => kids(one(doc.documentElement, group), n);
    const resources = new Map(list('Resources', 'Resource').map(r => [val(r, 'UID'), val(r, 'Name').trim()]));
    const assigned = new Map();
    for (const a of list('Assignments', 'Assignment')) {
      const name = resources.get(val(a, 'ResourceUID'));
      if (name) assigned.set(val(a, 'TaskUID'), [...(assigned.get(val(a, 'TaskUID')) || []), name]);
    }
    return list('Tasks', 'Task')
      .filter(t => val(t, 'UID') !== '0' && val(t, 'IsNull') !== '1' && val(t, 'OutlineLevel') !== '0')
      .map(t => {
        const ext = id => val(kids(t, 'ExtendedAttribute').find(e => val(e, 'FieldID') === id), 'Value').trim();
        const links = kids(t, 'PredecessorLink');
        return {
          x: val(t, 'UID'), go: ext(F_UID), statusText: ext(F_STATUS),
          name: val(t, 'Name'),
          startDate: day(val(t, 'Start') || val(t, 'ManualStart')),
          endDate: day(val(t, 'Finish') || val(t, 'ManualFinish')),
          milestone: val(t, 'Milestone') === '1',
          summary: val(t, 'Summary') === '1',
          progress: Number(val(t, 'PercentComplete')) || 0,
          level: Number(val(t, 'OutlineLevel')) || 1,
          notes: val(t, 'Notes').replace(/\r\n?/g, '\n').trimEnd(),
          preds: links.map(l => val(l, 'PredecessorUID')),
          oddLink: links.some(l => (val(l, 'Type') || '1') !== '1' || Number(val(l, 'LinkLag')) !== 0),
          resources: assigned.get(val(t, 'UID')) || [],
        };
      });
  }

  /* ---------- comparação (exportado x editado x servidor) ---------- */
  function diff(baseXml, editedXml, current, people) {
    const base = parseXml(baseXml), edited = parseXml(editedXml);
    if (!edited.length) throw new Error('O arquivo não tem tarefas.');
    const warnings = new Set();
    const baseByGo = new Map(base.map(t => [t.go, t]));
    const claimed = new Set();
    const claim = (t, go) => { if (!t.key && baseByGo.has(go) && !claimed.has(go)) { t.key = go; claimed.add(go); } };
    edited.forEach(t => { if (baseByGo.get(t.go)?.x === t.x) claim(t, t.go); });
    edited.forEach(t => claim(t, t.go));
    edited.forEach(t => { const b = base.find(o => o.x === t.x); if (!t.go && b && b.name === t.name) claim(t, b.go); });
    if (!claimed.size) throw new Error('Nenhuma tarefa corresponde à exportação. É o arquivo deste projeto?');
    edited.forEach(t => { if (!t.key) t.key = 'novo:' + t.x; });

    const byName = new Map(people.map(p => [resName(p, people).toLowerCase(), String(p._id)]));
    const normalize = (list, who) => {
      const keyOf = new Map(list.map(t => [t.x, t.key || t.go]));
      for (const t of list) {
        t.predecessors = t.preds.map(p => keyOf.get(p)).filter(Boolean).sort().join(',');
        const ids = t.resources.map(n => byName.get(n.toLowerCase())).filter(Boolean);
        if (who && t.resources.length > ids.length) warnings.add(`"${t.name}": recurso que não é stakeholder do projeto foi ignorado.`);
        if (who && ids.length > 1) warnings.add(`"${t.name}": o Go! Sipal aceita um responsável só.`);
        t.ids = ids;
      }
    };
    normalize(base, false);
    normalize(edited, true);

    const cur = new Map(current.map(t => [String(t.uid), t]));
    const curValue = (t, f) => f === 'startDate' || f === 'endDate' ? day(t[f])
      : f === 'predecessors' ? predList(t[f]).filter(p => cur.has(p)).sort().join(',')
      : f === 'progress' ? Math.round(Number(t[f]) || 0)
      : f === 'notes' ? String(t[f] || '').replace(/\r\n?/g, '\n').trimEnd()
      : String(t[f] || '');
    const changes = [];
    const add = c => changes.push({ checked: !c.conflict, ...c });

    for (const e of edited) {
      const b = baseByGo.get(e.key);
      if (!b) { add({ type: 'add', key: e.key, task: e, label: `Nova tarefa: ${e.name}` }); continue; }
      const c = cur.get(e.key);
      if (!c) { warnings.add(`"${e.name}" foi excluída no Go! Sipal depois da exportação; edição ignorada.`); continue; }
      const isGroup = e.summary || c.isGroup;
      if (e.oddLink) warnings.add(`"${e.name}": só vínculo Término-Início sem folga é suportado; tipo/folga serão perdidos.`);
      const wanted = {};
      if (e.name !== b.name) wanted.name = e.name;
      if (e.notes !== b.notes) wanted.notes = e.notes;
      if (e.predecessors !== b.predecessors) wanted.predecessors = e.predecessors;
      if (!isGroup) {
        if (e.startDate !== b.startDate) wanted.startDate = e.startDate;
        if (e.endDate !== b.endDate) wanted.endDate = e.endDate;
        if (e.ids.join() !== b.ids.join()) {
          const fresh = e.ids.find(i => !b.ids.includes(i)) || e.ids[0] || '';
          if (fresh || !e.resources.length) wanted.responsibleId = fresh;
        }
        const typed = Object.keys(ST).find(k => ST[k].toLowerCase() === e.statusText.toLowerCase());
        const textChanged = e.statusText !== b.statusText;
        if (textChanged && !typed) warnings.add(`"${e.name}": status "${e.statusText}" não reconhecido.`);
        let progress = e.progress, status = c.status;
        if (e.progress !== b.progress) {
          wanted.progress = progress;
          status = progress >= 100 ? 'completed' : progress <= 0 ? 'not_started' : c.status === 'delayed' ? 'delayed' : 'in_progress';
        }
        if (textChanged && typed) {
          status = typed;
          if (typed === 'completed') progress = 100;
          if (typed === 'not_started') progress = 0;
          if (typed === 'in_progress' && (progress <= 0 || progress >= 100)) {
            warnings.add(`"${e.name}": "Em andamento" exige avanço entre 1 e 99; status não alterado.`);
            status = c.status;
          }
          if (progress !== b.progress) wanted.progress = progress;
        }
        if (status !== c.status) wanted.status = status;
      }
      for (const [field, to] of Object.entries(wanted)) {
        const now = curValue(c, field);
        if (now === to) continue;
        const was = field === 'status' ? null : field === 'responsibleId' ? (b.ids[0] || '') : b[field];
        const conflict = was !== null && now !== was;
        add({ type: 'field', key: e.key, field, from: now, to, conflict, milestone: e.milestone, label: `${c.wbs} ${c.name}` });
      }
    }
    for (const b of base) {
      if (!claimed.has(b.go) && cur.has(b.go)) {
        add({ type: 'del', key: b.go, checked: false, label: `Excluir: ${cur.get(b.go).wbs} ${cur.get(b.go).name}` });
      }
    }
    const shape = list => list.filter(t => claimed.has(t.key || t.go)).map(t => `${t.key || t.go}@${t.level}`).join('|');
    const kept = base.filter(t => claimed.has(t.go));
    if (shape(kept) !== shape(edited)) {
      add({ type: 'struct', label: 'Nova ordem / hierarquia das tarefas' });
    }
    return { changes, warnings: [...warnings], edited };
  }

  /* ---------- aplica as mudanças marcadas ---------- */
  function apply(current, result, people, levelBase) {
    const { edited } = result;
    const sel = result.changes.filter(c => c.checked);
    let list = current.map(t => ({ ...t }));
    const find = k => list.find(t => String(t.uid) === k);
    const numeric = current.every(t => /^\d+$/.test(String(t.uid)));
    let max = numeric ? Math.max(0, ...current.map(t => Number(t.uid))) : 0;
    const newUid = () => !numeric ? crypto.randomUUID() : typeof current[0]?.uid === 'number' ? ++max : String(++max);
    const unassigned = current.find(t => !t.responsibleId);
    const noId = unassigned ? unassigned.responsibleId : null;
    const uidOf = new Map(current.map(t => [String(t.uid), String(t.uid)]));
    const added = sel.filter(c => c.type === 'add');
    added.forEach(c => uidOf.set(c.key, String(newUid())));
    const mapPreds = s => predList(s).map(k => uidOf.get(k)).filter(Boolean).join(',');
    const person = id => people.find(p => String(p._id) === id);

    for (const c of sel.filter(c => c.type === 'field')) {
      const t = find(c.key);
      if (!t) continue;
      if (c.field === 'predecessors') t.predecessors = mapPreds(c.to);
      else if (c.field === 'responsibleId') {
        t.responsibleId = c.to || noId;
        t.responsibleName = person(c.to)?.name || '';
      } else t[c.field] = c.to;
      if (c.field === 'startDate' || c.field === 'endDate') {
        t.duration = c.milestone && t.startDate === t.endDate ? 0 : bizDays(day(t.startDate), day(t.endDate));
      }
    }
    for (const c of added) {
      const e = c.task, uid = uidOf.get(c.key);
      const p = Math.min(100, Math.max(0, e.progress));
      const t = {
        uid: typeof current[0]?.uid === 'number' && numeric ? Number(uid) : uid,
        name: e.name, startDate: e.startDate, endDate: e.endDate, hours: 0,
        duration: e.milestone ? 0 : bizDays(e.startDate, e.endDate), timelineSource: 'system',
        predecessors: mapPreds(e.predecessors), responsibleId: e.ids[0] || noId,
        responsibleName: person(e.ids[0])?.name || '',
        status: p >= 100 ? 'completed' : p > 0 ? 'in_progress' : 'not_started', progress: p,
        notes: e.notes, level: e.level + levelBase - 1, isGroup: e.summary,
      };
      let at = 0;
      for (let i = edited.indexOf(e) - 1; i >= 0 && !at; i--) {
        const j = list.findIndex(o => String(o.uid) === uidOf.get(edited[i].key));
        if (j >= 0) at = j + 1;
      }
      list.splice(at, 0, t);
    }
    const gone = new Set(sel.filter(c => c.type === 'del').map(c => c.key));
    if (gone.size) {
      list = list.filter(t => !gone.has(String(t.uid)));
      list.forEach(t => {
        if (predList(t.predecessors).some(p => gone.has(p))) t.predecessors = predList(t.predecessors).filter(p => !gone.has(p)).join(',');
      });
    }
    const struct = sel.some(c => c.type === 'struct');
    if (struct) {
      const pool = new Map(list.map(t => [String(t.uid), t]));
      const ordered = [];
      for (const e of edited) {
        const t = pool.get(uidOf.get(e.key));
        if (t) { t.level = e.level + levelBase - 1; ordered.push(t); pool.delete(String(t.uid)); }
      }
      // tarefas fora do arquivo (criadas no Go! depois, ou exclusão não marcada) ficam após a vizinha anterior
      list.forEach((t, i) => {
        if (!pool.has(String(t.uid))) return;
        const prev = i ? ordered.indexOf(list[i - 1]) : -1;
        ordered.splice(prev + 1, 0, t);
      });
      list = ordered;
    }

    const kids = i => {
      const out = [];
      for (let j = i + 1; j < list.length && Number(list[j].level) > Number(list[i].level); j++) out.push(list[j]);
      return out;
    };
    if (struct || added.length || gone.size) {
      const orderBase = Math.min(...current.map(t => Number(t.order ?? 0)));
      const count = [];
      list.forEach((t, i) => {
        const depth = Math.max(0, Number(t.level) - levelBase);
        count.length = depth + 1;
        count[depth] = (count[depth] || 0) + 1;
        t.wbs = Array.from(count, n => n || 1).join('.');
        t.order = orderBase + i;
        const hasKids = kids(i).length > 0;
        if (hasKids) t.isGroup = true;
        else if (t.isGroup && current.some((o, k) => o.uid === t.uid && Number(current[k + 1]?.level) > Number(o.level))) t.isGroup = false;
      });
    }
    // grupos: mesmas regras da tela (datas min/máx, % média das folhas, status derivado),
    // só nos grupos cujo conteúdo mudou; os demais ficam como estão no servidor
    const sig = (arr, uid) => {
      const i = arr.findIndex(t => String(t.uid) === String(uid));
      if (i < 0) return '';
      const rows = [];
      for (let j = i + 1; j < arr.length && Number(arr[j].level) > Number(arr[i].level); j++) {
        const t = arr[j];
        rows.push(JSON.stringify([String(t.uid), !!t.isGroup,
          t.isGroup ? 0 : [day(t.startDate), day(t.endDate), Number(t.progress) || 0, t.status]]));
      }
      return rows.sort().join();
    };
    for (let i = list.length - 1; i >= 0; i--) {
      const g = list[i], all = kids(i);
      if (!g.isGroup || !all.length || sig(current, g.uid) === sig(list, g.uid)) continue;
      const leaves = all.filter(t => !t.isGroup);
      const s = all.map(t => day(t.startDate)).filter(Boolean).sort()[0];
      const e = all.map(t => day(t.endDate)).filter(Boolean).sort().pop();
      if (s && e) { g.startDate = s; g.endDate = e; g.duration = bizDays(s, e); }
      if (!leaves.length) continue;
      g.progress = Math.round(leaves.reduce((n, t) => n + (Number(t.progress) || 0), 0) / leaves.length);
      g.status = leaves.every(t => t.status === 'completed') ? 'completed'
        : leaves.some(t => t.status === 'delayed') ? 'delayed'
        : leaves.every(t => t.status === 'not_started') ? 'not_started' : 'in_progress';
    }
    return list;
  }

  if (typeof module !== 'undefined') { module.exports = { buildXml, parseXml, diff, apply, bizDays }; return; }

  /* ---------- API ---------- */
  const code = () => (location.pathname.match(/^\/projetos\/(GO-PRJ-\d+)/) || [])[1];
  async function api(path, options = {}) {
    const r = await fetch('/api/projects/' + path, { ...options,
      headers: { Authorization: 'Bearer ' + localStorage.getItem('token'), 'Content-Type': 'application/json' } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.success === false) throw new Error(j.message || j.error || 'Erro ' + r.status);
    return j;
  }
  // chamadas ao Sync App (localhost) passam pelo Tampermonkey, que ignora CORS
  const helper = (method, path, body, timeout = 180000) => new Promise((ok, fail) => GM_xmlhttpRequest({
    method, url: HELPER + path, data: body, timeout,
    headers: { 'X-GoSipal-MSP': '1', 'Content-Type': 'text/xml;charset=utf-8' },
    onload: r => r.status === 200 ? ok(r.responseText) : fail(new Error(r.responseText || 'Sync App: erro ' + r.status)),
    onerror: () => fail(new Error('offline')), ontimeout: () => fail(new Error('O Sync App não respondeu.')),
  }));

  /* ---------- sessão ---------- */
  const key = c => 'tm-msp-session:' + c;
  const load = c => JSON.parse(localStorage.getItem(key(c)) || 'null');
  const save = (c, s) => localStorage.setItem(key(c), JSON.stringify(s));
  const pendKey = c => 'tm-msp-open:' + c;

  async function exportSchedule(c) {
    const [sched, st] = await Promise.all([api(`${c}/schedule`), api(`${c}/stakeholders`)]);
    if (!sched.data?.length) throw new Error('Cronograma vazio.');
    const people = st.data.map(p => ({ _id: p._id, name: p.name, roleName: p.roleName }));
    const { xml, levelBase } = buildXml(c, sched.data, people);
    save(c, { xml, levelBase, people, at: Date.now() });
    return xml;
  }
  function download(name, text) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/xml' }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  /* ---------- macro do Project (VBA) ---------- */
  const MACRO = [
    "' Go! Sipal - integracao com o cronograma (v1.2.0)",
    "Private Function Prancheta() As Object",
    "  Set Prancheta = CreateObject(\"new:{1C3B4210-F441-11CE-B9EA-00AA006B1A69}\")",
    "End Function",
    "",
    "Public Sub AbrirDoGo()",
    "  Dim d As Object, s As String",
    "  Set d = Prancheta()",
    "  d.GetFromClipboard",
    "  s = d.GetText",
    "  If InStr(s, \"<Project\") = 0 Or InStr(s, \"ID GoSipal\") = 0 Then",
    "    MsgBox \"A area de transferencia nao tem um cronograma do Go! Sipal. Use 'Copiar p/ Project' na pagina.\", vbExclamation",
    "    Exit Sub",
    "  End If",
    "  Application.OpenXML s",
    "End Sub",
    "",
    "Public Sub DevolverAoGo()",
    "  Dim tmp As String, st As Object, s As String, d As Object",
    "  tmp = Environ(\"TEMP\") & \"\\gosipal-\" & Format(Now, \"yyyymmddhhnnss\") & \".xml\"",
    "  FileSaveAs Name:=tmp, Format:=pjXML",
    "  Set st = CreateObject(\"ADODB.Stream\")",
    "  st.Type = 2",
    "  st.Charset = \"utf-8\"",
    "  st.Open",
    "  st.LoadFromFile tmp",
    "  s = st.ReadText",
    "  st.Close",
    "  Kill tmp",
    "  Set d = Prancheta()",
    "  d.SetText s",
    "  d.PutInClipboard",
    "  MsgBox \"Copiado. Volte ao Go! Sipal e clique em 'Colar do Project'.\", vbInformation",
    "End Sub",
  ].join('\r\n');

  /* ---------- interface ---------- */
  let toastEl, toastTimer;
  function el(tagName, props = {}, ...children) {
    const e = Object.assign(document.createElement(tagName), props);
    e.append(...children);
    return e;
  }
  const button = (text, onclick, primary) => el('button', { textContent: text, onclick,
    style: `padding:6px 10px;border-radius:6px;border:1px solid #475569;cursor:pointer;color:#fff;background:${primary ? '#0891b2' : '#334155'}` });
  const say = text => {
    toastEl?.remove();
    toastEl = el('div', { textContent: text, style: 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:100001;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:8px;padding:8px 14px;font-size:13px;max-width:80vw' });
    document.body.append(toastEl);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl?.remove(), 7000);
  };
  const guard = fn => async () => { try { await fn(); } catch (e) { say('⚠ ' + e.message); } };

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); }
    catch (e) {
      const ta = el('textarea', { value: text, style: 'position:fixed;opacity:0' });
      document.body.append(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove();
      if (!ok) throw new Error('Não consegui copiar para a área de transferência.');
    }
  }

  async function review(c, editedXml) {
    const s = load(c);
    if (!s) throw new Error('Não há exportação registrada neste navegador. Use "Abrir no Project" ou "Copiar p/ Project" primeiro.');
    const sched = await api(`${c}/schedule`);
    const result = diff(s.xml, editedXml, sched.data, s.people);
    if (!result.changes.length) return say('Nenhuma alteração para importar.');
    const names = new Map([...sched.data.map(t => [String(t.uid), t.wbs]), ...result.edited.filter(e => e.key.startsWith('novo:')).map(e => [e.key, 'nova'])]);
    const show = (f, v) => f === 'startDate' || f === 'endDate' ? br(v)
      : f === 'status' ? ST[v] || v : f === 'responsibleId' ? s.people.find(p => p._id === v)?.name || '—'
      : f === 'predecessors' ? predList(v).map(k => names.get(k) || '?').join(', ') || '—'
      : String(v === '' ? '—' : v).slice(0, 120);
    const dlg = el('div', { style: 'position:fixed;inset:0;z-index:100000;background:#000a;display:flex;align-items:center;justify-content:center' });
    const rows = result.changes.map(ch => {
      const box = el('input', { type: 'checkbox', checked: ch.checked, onchange: () => { ch.checked = box.checked; } });
      const detail = ch.type === 'field' ? ` — ${LABEL[ch.field]}: ${show(ch.field, ch.from)} → ${show(ch.field, ch.to)}` : '';
      return el('label', { style: 'display:flex;gap:8px;padding:4px 0;border-bottom:1px solid #334155' }, box,
        el('span', { textContent: ch.label + detail + (ch.conflict ? ' ⚠ também mudou no Go! Sipal' : '') }));
    });
    const ok = button('Gravar no Go! Sipal', async () => {
      ok.disabled = true;
      try {
        if (!result.changes.some(x => x.checked)) throw new Error('Nada marcado.');
        const tasks = apply(sched.data, result, s.people, s.levelBase);
        localStorage.setItem('tm-msp-backup:' + c, JSON.stringify(sched.data));
        await api(`${c}/schedule`, { method: 'PUT', body: JSON.stringify({ tasks, expectedRevision: sched.revision }) });
        localStorage.removeItem(key(c));
        location.reload();
      } catch (e) { ok.disabled = false; alert('Não foi gravado: ' + e.message); }
    }, true);
    dlg.append(el('div', { style: 'background:#0f172a;color:#e2e8f0;border-radius:10px;padding:16px;width:min(900px,94vw);max-height:88vh;overflow:auto;font-size:13px' },
      el('h3', { textContent: `Revisar importação — ${c}`, style: 'font-size:16px;margin-bottom:8px' }),
      ...result.warnings.map(w => el('div', { textContent: '⚠ ' + w, style: 'color:#fbbf24' })),
      ...rows,
      el('div', { style: 'display:flex;gap:8px;justify-content:flex-end;margin-top:12px' }, button('Cancelar', () => dlg.remove()), ok)));
    document.body.append(dlg);
  }

  /* --- caminho 1: Sync App (ClickOnce) --- */
  function installDialog(reason) {
    const dlg = el('div', { style: 'position:fixed;inset:0;z-index:100000;background:#000a;display:flex;align-items:center;justify-content:center' },
      el('div', { style: 'background:#0f172a;color:#e2e8f0;border-radius:10px;padding:16px;width:min(560px,94vw);font-size:13px;line-height:1.5' },
        el('h3', { textContent: 'Instalar o Sync App (uma vez)', style: 'font-size:16px;margin-bottom:8px' }),
        reason ? el('p', { textContent: '⚠ ' + reason, style: 'color:#fbbf24;margin-bottom:8px' }) : '',
        el('ol', { style: 'padding-left:18px;margin-bottom:10px' },
          el('li', { textContent: 'Clique em "Baixar instalador" e abra o arquivo GoSipalSync.application (no Edge, o próprio navegador abre o instalador).' }),
          el('li', { textContent: 'Confirme a instalação. O app fica na bandeja do Windows e inicia com o Windows.' }),
          el('li', { textContent: 'Volte aqui e clique em "Abrir no Project".' })),
        el('p', { textContent: 'O certificado é autoassinado: o Windows/antivírus pode mostrar um aviso de editor desconhecido. Se bloquear, use "Copiar p/ Project" (macro), que não instala nada.', style: 'color:#94a3b8;margin-bottom:10px' }),
        el('div', { style: 'display:flex;gap:8px;justify-content:flex-end' }, button('Fechar', () => dlg.remove()),
          button('Baixar instalador', () => { window.open(INSTALL_URL, '_blank'); }, true))));
    document.body.append(dlg);
  }

  const watching = new Set();
  async function watch(c, id) {
    if (watching.has(id)) return;
    watching.add(id);
    try {
      for (;;) {
        await new Promise(r => setTimeout(r, 2500));
        const st = JSON.parse(await helper('GET', '/status?id=' + id, undefined, 10000));
        if (st.state === 'aberto') continue;
        localStorage.removeItem(pendKey(c));
        if (st.state === 'erro') throw new Error(st.message || 'Falha ao converter o arquivo do Project.');
        if (!st.changed) return say('Project fechado sem alterações.');
        return await review(c, await helper('GET', '/result?id=' + id));
      }
    } catch (e) {
      if (e.message === 'offline') say('⚠ O Sync App parou de responder. Abra-o de novo e clique em "Abrir no Project" para retomar.');
      else { localStorage.removeItem(pendKey(c)); say('⚠ ' + e.message); }
    } finally { watching.delete(id); }
  }

  async function openInProject() {
    const c = code();
    let version;
    try { version = (await helper('GET', '/ping', undefined, 3000)).trim(); }
    catch (e) { return installDialog(); }
    if (version !== APP_PROTOCOL) return installDialog(`O Sync App instalado usa o protocolo ${version}; este script espera ${APP_PROTOCOL}. Reinstale ou atualize o app.`);
    const xml = await exportSchedule(c);
    const { id } = JSON.parse(await helper('POST', '/open', xml));
    localStorage.setItem(pendKey(c), id);
    say('Aberto no MS Project. Edite, salve e feche o arquivo: as alterações serão importadas aqui.');
    watch(c, id);
  }

  /* --- caminho 2: macro + área de transferência (sem instalar nada) --- */
  async function copyToProject() {
    const c = code();
    await copyText(await exportSchedule(c));
    say('Copiado. No Project, clique em "Abrir do Go!" (macro).');
  }
  async function pasteFromProject() {
    const c = code();
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch (e) { /* cai na caixa de colagem */ }
    if (text.includes('<Project')) return review(c, text);
    const area = el('textarea', { placeholder: 'Ctrl+V aqui', style: 'width:100%;height:120px;background:#1e293b;color:#e2e8f0;border:1px solid #475569;border-radius:6px;padding:6px' });
    const dlg = el('div', { style: 'position:fixed;inset:0;z-index:100000;background:#000a;display:flex;align-items:center;justify-content:center' },
      el('div', { style: 'background:#0f172a;color:#e2e8f0;border-radius:10px;padding:16px;width:min(520px,94vw);font-size:13px' },
        el('p', { textContent: 'Não consegui ler a área de transferência. Cole aqui o conteúdo copiado pelo Project ("Devolver ao Go!").', style: 'margin-bottom:8px' }), area,
        el('div', { style: 'display:flex;gap:8px;justify-content:flex-end;margin-top:10px' }, button('Cancelar', () => dlg.remove()),
          button('Continuar', guard(async () => {
            if (!area.value.includes('<Project')) throw new Error('O texto colado não é um cronograma do Project.');
            dlg.remove(); await review(c, area.value);
          }), true))));
    document.body.append(dlg);
    area.focus();
  }
  function macroDialog() {
    const dlg = el('div', { style: 'position:fixed;inset:0;z-index:100000;background:#000a;display:flex;align-items:center;justify-content:center' },
      el('div', { style: 'background:#0f172a;color:#e2e8f0;border-radius:10px;padding:16px;width:min(560px,94vw);font-size:13px;line-height:1.5' },
        el('h3', { textContent: 'Instalar a macro no MS Project (uma vez)', style: 'font-size:16px;margin-bottom:8px' }),
        el('ol', { style: 'padding-left:18px;margin-bottom:10px' },
          el('li', { textContent: 'Clique em "Copiar macro" abaixo.' }),
          el('li', { textContent: 'No Project, tecle Alt+F11. No painel esquerdo, selecione "Project (Global.MPT)" → menu Inserir → Módulo.' }),
          el('li', { textContent: 'Cole (Ctrl+V) no módulo e feche o editor.' }),
          el('li', { textContent: 'Arquivo → Opções → Barra de Ferramentas de Acesso Rápido → "Macros": adicione AbrirDoGo e DevolverAoGo.' }),
          el('li', { textContent: 'Uso: Copiar p/ Project (página) → Abrir do Go! (Project) → edite → Devolver ao Go! (Project) → Colar do Project (página).' })),
        el('p', { textContent: 'Se o Project bloquear macros, a política de segurança da empresa está impedindo. "Devolver ao Go!" salva uma cópia XML temporária, e o projeto aberto passa a apontar para ela; feche sem salvar.', style: 'color:#94a3b8;margin-bottom:10px' }),
        el('div', { style: 'display:flex;gap:8px;justify-content:flex-end' }, button('Fechar', () => dlg.remove()),
          button('Copiar macro', guard(async () => { await copyText(MACRO); say('Macro copiada.'); }), true))));
    document.body.append(dlg);
  }
  const undo = async () => {
    const c = code(), backup = localStorage.getItem('tm-msp-backup:' + c);
    if (!backup) throw new Error('Não há backup deste projeto.');
    if (!confirm('Substituir o cronograma atual pelo anterior à última importação? Edições feitas depois dela serão perdidas.')) return;
    const { revision } = await api(`${c}/schedule`);
    await api(`${c}/schedule`, { method: 'PUT', body: JSON.stringify({ tasks: JSON.parse(backup), expectedRevision: revision }) });
    location.reload();
  };

  /* botões na barra do cronograma, no estilo dos nativos */
  const CLS = 'px-2 py-1 text-xs bg-white/5 border border-white/10 rounded-lg hover:bg-white/10 text-gray-300 transition-colors whitespace-nowrap';
  const native = (text, title, fn) => {
    const b = el('button', { textContent: text, title, className: CLS, onclick: guard(fn) });
    b.dataset.tmMsp = '1';
    return b;
  };
  function menu(anchor) {
    document.querySelector('[data-tm-msp-menu]')?.remove();
    const r = anchor.getBoundingClientRect();
    const m = el('div', { className: 'bg-gray-900 border border-white/10 rounded-lg p-1 flex flex-col gap-1',
      style: `position:fixed;z-index:100000;top:${r.bottom + 4}px;right:${innerWidth - r.right}px` });
    m.dataset.tmMspMenu = '1';
    for (const [t, f] of [['⬇ Instalar Sync App', installDialog], ['🧩 Instalar macro no Project', macroDialog], ['↺ Desfazer última importação', guard(undo)]]) {
      m.append(el('button', { textContent: t, className: CLS + ' text-left', onclick: () => { m.remove(); f(); } }));
    }
    document.body.append(m);
    setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }), 0);
  }
  const resumed = new Set();
  function mount() {
    const c = code();
    const on = c && (/\/cronograma$/.test(location.pathname) || new URLSearchParams(location.search).get('tab') === 'cronograma');
    const full = on && [...document.querySelectorAll('button')].find(b => /Tela cheia/.test(b.textContent));
    if (!full) return document.querySelectorAll('[data-tm-msp]').forEach(e => e.remove());
    if (full.parentElement.querySelector('[data-tm-msp]')) return;
    const more = native('⋯ Project', 'Instalar Sync App ou macro; desfazer importação', async () => menu(more));
    full.after(native('📂 Abrir no Project', 'Abre o cronograma no MS Project (Sync App) e importa as edições ao fechar', openInProject),
      native('📊 Copiar p/ Project', 'Alternativa sem instalar app: copia o cronograma para a macro Abrir do Go!', copyToProject),
      native('📥 Colar do Project', 'Importa as edições copiadas pela macro Devolver ao Go!', pasteFromProject), more);
    // retoma a espera de uma sessão aberta antes de recarregar a página
    const id = localStorage.getItem(pendKey(c));
    if (id && !resumed.has(c)) { resumed.add(c); watch(c, id); }
  }
  setInterval(mount, 800);
})();
