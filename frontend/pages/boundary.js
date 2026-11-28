import {needle} from '../needle-api.js';
import {disposition, options, patterns, selectFelt} from '../needle-state.js';
import {action} from '../needle-form.js';
import {can, esc, flash, table, tag} from '../ui.js';

function landscape(result) {
  if (!result.needles.length) return '<p class="empty">该毡片还没有针脚。先到坐标带录入量测。</p>';
  return `<h3>${esc(result.felt)} · 基准边界</h3>
    <p>${esc(result.reference_count)} 个正常标注共同确定边界。0 线左侧需要复核，过渡针保留记录。</p>
    <ol class="band">${result.needles.map(row => `<li>
      <strong>针 ${esc(row.ordinal)}</strong><div class="score-axis" aria-hidden="true"><span style="--at:${Math.min(95, Math.max(4, 50 + row.score * 65)).toFixed(2)}%"></span></div>
      <small>${row.score.toFixed(4)}</small>${tag(disposition[row.disposition], row.disposition)}
    </li>`).join('')}</ol>`;
}

function blindReport(result) {
  const folds = table(['线型','留出基准毡','参与拟合针数','判定的正常针','判成异常'],
    result.folds.map(row => [patterns[row.pattern] ?? row.pattern, row.held_out,
      row.status === 'judged' ? row.reference_count : '—',
      row.status === 'judged' ? row.judged : '—',
      row.status === 'judged' ? row.flagged : '—']));
  if (result.failed_holds.length) {
    return folds + `<p class="status error" role="status">留出 ${result.failed_holds.map(esc).join('、')} 后不满足原有拟合条件（至少八个已确认正常针脚、中心化特征矩阵秩至少为 2），整单不给出误判率。</p>`;
  }
  if (!result.complete) return folds + '<p class="status error" role="status">盲测尚未判完全部基准毡，暂不给出误判率。</p>';
  if (!result.judged) return folds + `<p class="status" role="status">全部 ${result.folds.length} 块基准毡判完，但留出毡上没有可判定的正常针。</p>`;
  return folds + `<p class="status ok" role="status">全部 ${result.folds.length} 块基准毡判完：正常针 ${result.judged} 个中误判 ${result.flagged} 个，误判率 ${(result.rate * 100).toFixed(2)}%。</p>`;
}

export async function boundary(root) {
  const rows = (await needle.felts()).filter(row => row.cohort === 'exercise');
  root.innerHTML = `<h2>基准边界回看</h2><p>同线型基准拟合单类 SVM。每一条复练签都需要教师确认。</p>
    ${rows.length && can('operator','admin') ? `<form id="run-boundary" class="control-line">
      <label>练习毡片<select name="felt">${options(rows)}</select></label>
      <button type="submit">计算边界</button><p role="status" data-status hidden></p></form>` : ''}
    <section id="boundary-out" class="review-sheet"><p class="empty">选择已有量测的练习毡并运行计算。</p></section>
    ${can('operator','admin') ? `<section id="blind-out" class="review-sheet">
      <h3>基准盲测 · 正常针误判率</h3>
      <p>按线型轮流留出一整块基准毡，用其余基准毡拟合，再判留出毡上已确认正常的针脚。只用接单时已确认的标注；中断后继续原单，已判完的毡不重算；全部判完才给出误判率。</p>
      <form id="run-blind" class="control-line"><button type="submit">运行盲测</button>
        <p role="status" data-status hidden></p></form>
      <div id="blind-result"></div></section>` : ''}`;
  const run = root.querySelector('#run-boundary');
  const output = root.querySelector('#boundary-out');
  action(run, async ({felt}) => {
    selectFelt(felt);
    const result = await needle.boundary(felt);
    const candidates = result.needles.filter(row => row.disposition === 'candidate');
    output.innerHTML = landscape(result);
    flash(run, '');
    if (!can('admin') || !candidates.length) return;
    output.insertAdjacentHTML('beforeend', `<form id="assign-slip" class="control-line">
      <label>复练针号<select name="ordinal">${candidates.map(row => '<option>' + esc(row.ordinal) + '</option>').join('')}</select></label>
      <label>下次课安排<input name="assignment" minlength="4" value="周三实训课补描一条" required></label>
      <button type="submit">签发复练</button><p role="status" data-status hidden></p></form>`);
    const form = output.querySelector('#assign-slip');
    action(form, async body => {
      const slip = await needle.issue({felt_code: felt, ordinal: Number(body.ordinal), assignment: body.assignment});
      flash(form, slip.felt_code + ' 第 ' + slip.ordinal + ' 针已签发复练');
    });
  });
  const blind = root.querySelector('#run-blind');
  const blindOut = root.querySelector('#blind-result');
  action(blind, async () => {
    blindOut.innerHTML = '';
    const result = await needle.blind();
    blindOut.innerHTML = blindReport(result);
    flash(blind, '盲测已完成');
  });
}
