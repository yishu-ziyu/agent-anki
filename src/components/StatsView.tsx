import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { HeatmapDay, HistogramBin, RetentionWindow, StudyStatsPayload } from '../types.js';
import { ipc } from '../ipc.js';

interface StatsViewProps {
  onToast: (msg: string, isErr?: boolean) => void;
}

function fmtPct(v: number | null | undefined): string {
  if (v == null || Number.isNaN(v)) return '--';
  return `${v.toFixed(1)}%`;
}

function fmtMinutes(ms: number): string {
  if (ms <= 0) return '0 分钟';
  const mins = ms / 60000;
  if (mins < 1) return '<1 分钟';
  if (mins < 60) return `${Math.round(mins)} 分钟`;
  return `${(mins / 60).toFixed(1)} 小时`;
}

function RetentionRow({
  label,
  win,
  targetPct,
}: {
  label: string;
  win: RetentionWindow;
  targetPct: number;
}) {
  const delta = win.matureRate != null ? win.matureRate - targetPct : null;
  return (
    <tr>
      <td className="stats-td-label">{label}</td>
      <td className="stats-num">
        {fmtPct(win.youngRate)}
        <span className="stats-sub-num">
          {win.youngPass}/{win.youngTotal}
        </span>
      </td>
      <td className="stats-num">
        <strong>{fmtPct(win.matureRate)}</strong>
        <span className="stats-sub-num">
          {win.maturePass}/{win.matureTotal}
        </span>
      </td>
      <td className="stats-num">
        {fmtPct(win.totalRate)}
        <span className="stats-sub-num">{win.totalCount} 次</span>
      </td>
      <td className="stats-num">
        {delta == null ? (
          <span className="stats-sub-num">样本不足</span>
        ) : (
          <span className={delta >= -2 ? 'stats-delta good' : 'stats-delta warn'}>
            {delta >= 0 ? `+${delta.toFixed(1)}%` : `${delta.toFixed(1)}%`}
          </span>
        )}
      </td>
    </tr>
  );
}

function MiniHistogram({
  title,
  summary,
  bins,
}: {
  title: string;
  summary: string;
  bins: HistogramBin[];
}) {
  const maxVal = Math.max(1, ...bins.map((b) => b.count));
  return (
    <div className="stats-mini-card">
      <div className="stats-mini-head">
        <span>{title}</span>
        <span className="stats-mini-val">{summary}</span>
      </div>
      <div className="stats-mini-bars">
        {bins.map((b) => {
          const pct = Math.round((b.count / maxVal) * 100);
          return (
            <div key={b.label} className="stats-mini-col" title={`${b.label}: ${b.count} 张`}>
              <div className="stats-mini-track">
                <div
                  className="stats-mini-fill"
                  style={{ height: `${b.count > 0 ? Math.max(6, pct) : 0}%` }}
                />
              </div>
              <span className="stats-mini-lbl">{b.label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function StatsView({ onToast }: StatsViewProps) {
  const [stats, setStats] = useState<StudyStatsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [hoverDay, setHoverDay] = useState<HeatmapDay | null>(null);
  const [hoverDueIdx, setHoverDueIdx] = useState<number | null>(null);
  const [hoverHour, setHoverHour] = useState<number | null>(null);

  const load = useCallback(
    async (refreshAnki = false) => {
      if (refreshAnki) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      try {
        const payload = await ipc.getStudyStats(refreshAnki);
        setStats(payload);
        if (refreshAnki) {
          onToast(`已重新同步 Anki 历史记录 (${payload.ankiHistoryCount.toLocaleString()} 条)`);
        }
      } catch (err) {
        onToast(String(err), true);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [onToast]
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const heatmapWeeks = useMemo(() => {
    if (!stats || stats.heatmap.length === 0) return { cols: [] as Array<Array<HeatmapDay | null>>, months: [] as Array<{ col: number; label: string }> };
    const firstDate = new Date(`${stats.heatmap[0].date}T00:00:00`);
    const leadPad = Number.isNaN(firstDate.getDay()) ? 0 : firstDate.getDay();
    const padded: Array<HeatmapDay | null> = [
      ...Array.from({ length: leadPad }, () => null),
      ...stats.heatmap,
    ];
    const cols: Array<Array<HeatmapDay | null>> = [];
    for (let i = 0; i < padded.length; i += 7) {
      const slice = padded.slice(i, i + 7);
      while (slice.length < 7) slice.push(null);
      cols.push(slice);
    }
    const months: Array<{ col: number; label: string }> = [];
    let lastMonth = '';
    cols.forEach((col, cIdx) => {
      const firstValid = col.find((d) => d !== null);
      if (firstValid) {
        const ym = firstValid.date.slice(0, 7);
        const mm = `${Number(firstValid.date.slice(5, 7))}月`;
        if (ym !== lastMonth && (cIdx === 0 || cIdx - (months[months.length - 1]?.col ?? -10) >= 3)) {
          months.push({ col: cIdx, label: mm });
          lastMonth = ym;
        }
      }
    });
    return { cols, months };
  }, [stats]);

  if (loading && !stats) {
    return (
      <div className="page-wrap">
        <div className="empty-box" style={{ paddingTop: 72 }}>
          <span className="text-shimmer">正在汇总 Anki 历史与 FSRS-7 复习数据…</span>
        </div>
      </div>
    );
  }

  if (!stats) {
    return (
      <div className="page-wrap">
        <div className="empty-box" style={{ paddingTop: 72 }}>
          <h3>暂时无法读取学习统计</h3>
          <button type="button" className="btn" onClick={() => void load(false)}>
            重试
          </button>
        </div>
      </div>
    );
  }

  const targetPct = stats.fsrsDist.desiredRetention * 100;
  const maxDue = Math.max(1, ...stats.futureDue.buckets.map((b) => b.count));
  const maxHour = Math.max(1, ...stats.hourly.map((h) => h.count));
  const peakHours = [...stats.hourly]
    .filter((h) => h.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 3)
    .map((h) => `${String(h.hour).padStart(2, '0')}:00`);

  const maturity = stats.cardMaturity;
  const matDenom = Math.max(1, maturity.totalActive);
  const btnTotal = Math.max(
    1,
    stats.answerButtons.again +
      stats.answerButtons.hard +
      stats.answerButtons.good +
      stats.answerButtons.easy
  );
  const hoveredDue = hoverDueIdx != null ? stats.futureDue.buckets[hoverDueIdx] : null;
  const hoveredHourItem = hoverHour != null ? stats.hourly[hoverHour] : null;

  return (
    <div className="page-wrap stats-page">
      <header className="page-head">
        <div>
          <h1 className="page-title">学习数据统计</h1>
          <p className="page-sub">
            融合本机 Anki 历史 {stats.ankiHistoryCount.toLocaleString()} 条 + Agent Anki{' '}
            {stats.localEventsCount.toLocaleString()} 条复习记录 · 换日线{' '}
            {String(stats.rolloverHour).padStart(2, '0')}:00
          </p>
        </div>
        <button
          type="button"
          className="btn btn-sm"
          disabled={refreshing}
          onClick={() => void load(true)}
        >
          <RefreshCw size={13} />
          {refreshing ? '同步中…' : '刷新 Anki 历史'}
        </button>
      </header>

      <section className="stats-kpi-grid" aria-label="核心学习指标">
        <div className="stats-kpi">
          <span className="stats-kpi-label">累计复习</span>
          <strong className="stats-kpi-val">{stats.totalReviews.toLocaleString()}</strong>
          <span className="stats-kpi-sub">
            今日 {stats.todayReviews} 次 · 活跃 {stats.activeDays} 天
          </span>
        </div>
        <div className="stats-kpi">
          <span className="stats-kpi-label">连续学习</span>
          <strong className="stats-kpi-val">{stats.currentStreak} 天</strong>
          <span className="stats-kpi-sub">历史最长连胜 {stats.longestStreak} 天</span>
        </div>
        <div className="stats-kpi">
          <span className="stats-kpi-label">累计用时</span>
          <strong className="stats-kpi-val">{stats.totalStudyHours.toFixed(1)} h</strong>
          <span className="stats-kpi-sub">
            活跃日均 {Math.round(stats.avgReviewsPerActiveDay)} 次
          </span>
        </div>
        <div className="stats-kpi">
          <span className="stats-kpi-label">成熟卡保留率</span>
          <strong className="stats-kpi-val">{fmtPct(stats.trueRetention.allTime.matureRate)}</strong>
          <span className="stats-kpi-sub">FSRS-7 目标 {targetPct.toFixed(0)}%</span>
        </div>
      </section>

      <section className="panel stats-panel">
        <div className="section-bar stats-sec-head">
          <span>365 天复习热力图</span>
          <span className="stats-hover-readout">
            {hoverDay
              ? `${hoverDay.date} · ${hoverDay.count} 次 · ${fmtMinutes(hoverDay.timeMs)}`
              : `今日已完成 ${stats.todayReviews} 次 (${fmtMinutes(stats.todayTimeMs)})`}
          </span>
        </div>

        <div className="heatmap-scroll">
          <div className="heatmap-months">
            {heatmapWeeks.months.map((m) => (
              <span
                key={`${m.col}-${m.label}`}
                className="heatmap-month-lbl"
                style={{ gridColumnStart: m.col + 1 }}
              >
                {m.label}
              </span>
            ))}
          </div>
          <div className="heatmap-body">
            <div className="heatmap-weekdays" aria-hidden="true">
              <span />
              <span>一</span>
              <span />
              <span>三</span>
              <span />
              <span>五</span>
              <span />
            </div>
            <div className="heatmap-grid">
              {heatmapWeeks.cols.map((col, ci) => (
                <div key={ci} className="heatmap-col">
                  {col.map((day, ri) =>
                    day ? (
                      <button
                        key={day.date}
                        type="button"
                        className={`heat-cell heat-${day.level}`}
                        aria-label={`${day.date} ${day.count} 次`}
                        onMouseEnter={() => setHoverDay(day)}
                        onFocus={() => setHoverDay(day)}
                        onMouseLeave={() => setHoverDay(null)}
                      />
                    ) : (
                      <span key={`pad-${ci}-${ri}`} className="heat-cell heat-pad" />
                    )
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="heatmap-legend">
          <span>少</span>
          {[0, 1, 2, 3, 4].map((lv) => (
            <span key={lv} className={`heat-cell heat-${lv}`} />
          ))}
          <span>多</span>
        </div>
      </section>

      <div className="stats-two-col">
        <section className="panel stats-panel">
          <div className="section-bar stats-sec-head">
            <span>未来 30 天到期预测</span>
            <span className="stats-hover-readout">
              {hoveredDue
                ? `${hoveredDue.date} (+${hoveredDue.dayOffset}天) · ${hoveredDue.count} 张 (累计 ${hoveredDue.cumulative})`
                : `积压 ${stats.futureDue.backlogCount} · 今日 ${stats.futureDue.dueNowCount} · 新卡 ${stats.futureDue.newCount}`}
            </span>
          </div>

          <div className="stats-bar-chart" role="img" aria-label="未来 30 天每日到期数量柱状图">
            {stats.futureDue.buckets.map((b, i) => {
              const hPct = b.count > 0 ? Math.max(6, Math.round((b.count / maxDue) * 100)) : 0;
              return (
                <div
                  key={b.date}
                  className={`stats-bar-col${hoverDueIdx === i ? ' active' : ''}`}
                  onMouseEnter={() => setHoverDueIdx(i)}
                  onMouseLeave={() => setHoverDueIdx(null)}
                >
                  <div className="stats-bar-track">
                    <div
                      className={`stats-bar-fill${i === 0 ? ' accent' : ''}`}
                      style={{ height: `${hPct}%` }}
                    />
                  </div>
                  <span className="stats-bar-axis">
                    {i === 0 ? '今' : i % 5 === 0 ? `+${i}` : ''}
                  </span>
                </div>
              );
            })}
          </div>

          <div className="stats-foot-note">
            当前卡库待复习 {stats.futureDue.dueNowCount} 张（含逾期积压{' '}
            {stats.futureDue.backlogCount} 张），前置未解锁 {stats.futureDue.lockedCount} 张。
          </div>
        </section>

        <section className="panel stats-panel">
          <div className="section-bar stats-sec-head">
            <span>卡片成熟度与按键分布</span>
            <span className="stats-hover-readout">
              平均间隔 {maturity.avgIntervalDays.toFixed(1)} 天
            </span>
          </div>

          <div className="stats-stack-bar" aria-label="卡片成熟度比例">
            {[
              { key: 'mature', count: maturity.matureCount, cls: 'seg-mature' },
              { key: 'young', count: maturity.youngCount, cls: 'seg-young' },
              { key: 'learning', count: maturity.learningCount, cls: 'seg-learn' },
              { key: 'new', count: maturity.newCount, cls: 'seg-new' },
            ].map((s) =>
              s.count > 0 ? (
                <div
                  key={s.key}
                  className={`stats-stack-seg ${s.cls}`}
                  style={{ width: `${(s.count / matDenom) * 100}%` }}
                />
              ) : null
            )}
          </div>

          <div className="stats-legend-grid">
            <div className="stats-legend-item">
              <span className="stats-dot seg-mature" />
              <span>成熟卡 (&gt;=21天)</span>
              <strong>{maturity.matureCount}</strong>
            </div>
            <div className="stats-legend-item">
              <span className="stats-dot seg-young" />
              <span>年轻卡 (&lt;21天)</span>
              <strong>{maturity.youngCount}</strong>
            </div>
            <div className="stats-legend-item">
              <span className="stats-dot seg-learn" />
              <span>学习中</span>
              <strong>{maturity.learningCount}</strong>
            </div>
            <div className="stats-legend-item">
              <span className="stats-dot seg-new" />
              <span>未学新卡</span>
              <strong>{maturity.newCount}</strong>
            </div>
          </div>

          <div className="stats-divider" />

          <div className="stats-btn-dist">
            {[
              { label: '重来 (Again)', count: stats.answerButtons.again, tone: 'again' },
              { label: '困难 (Hard)', count: stats.answerButtons.hard, tone: 'hard' },
              { label: '记得 (Good)', count: stats.answerButtons.good, tone: 'good' },
              { label: '轻松 (Easy)', count: stats.answerButtons.easy, tone: 'easy' },
            ].map((item) => {
              const pct = (item.count / btnTotal) * 100;
              return (
                <div key={item.label} className="stats-dist-row">
                  <span className="stats-dist-lbl">{item.label}</span>
                  <div className="stats-dist-track">
                    <div className={`stats-dist-fill ${item.tone}`} style={{ width: `${pct}%` }} />
                  </div>
                  <span className="stats-dist-val">{pct.toFixed(1)}%</span>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      <section className="panel stats-panel">
        <div className="section-bar stats-sec-head">
          <span>真实记忆保留率 (True Retention)</span>
          <span className="stats-hover-readout">
            对照 FSRS-7 目标线 {targetPct.toFixed(0)}%（仅统计跨天复习卡）
          </span>
        </div>

        <div className="stats-table-wrap">
          <table className="stats-table">
            <thead>
              <tr>
                <th>时间窗口</th>
                <th>年轻卡 (&lt;21天)</th>
                <th>成熟卡 (&gt;=21天)</th>
                <th>综合保留率</th>
                <th>与目标偏差</th>
              </tr>
            </thead>
            <tbody>
              <RetentionRow label="近 7 天" win={stats.trueRetention.last7d} targetPct={targetPct} />
              <RetentionRow label="近 30 天" win={stats.trueRetention.last30d} targetPct={targetPct} />
              <RetentionRow label="全部历史" win={stats.trueRetention.allTime} targetPct={targetPct} />
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel stats-panel">
        <div className="section-bar stats-sec-head">
          <span>FSRS-7 记忆状态分布 ({stats.fsrsDist.trackedCards} 张已学卡)</span>
          <span className="stats-hover-readout">基于当前个性化权重与实例曲线实时计算</span>
        </div>

        <div className="stats-hist-grid">
          <MiniHistogram
            title="记忆稳定度 (s90)"
            summary={
              stats.fsrsDist.avgStabilityS90 != null
                ? `均值 ${stats.fsrsDist.avgStabilityS90.toFixed(1)} 天`
                : '暂无'
            }
            bins={stats.fsrsDist.stabilityBins}
          />
          <MiniHistogram
            title="卡片难度 (D)"
            summary={
              stats.fsrsDist.avgDifficulty != null
                ? `均值 ${stats.fsrsDist.avgDifficulty.toFixed(2)}`
                : '暂无'
            }
            bins={stats.fsrsDist.difficultyBins}
          />
          <MiniHistogram
            title="当前提取概率 (R)"
            summary={
              stats.fsrsDist.avgRetrievability != null
                ? `均值 ${(stats.fsrsDist.avgRetrievability * 100).toFixed(1)}%`
                : '暂无'
            }
            bins={stats.fsrsDist.retrievabilityBins}
          />
        </div>
      </section>

      <section className="panel stats-panel">
        <div className="section-bar stats-sec-head">
          <span>24 小时复习时段分布</span>
          <span className="stats-hover-readout">
            {hoveredHourItem
              ? `${String(hoveredHourItem.hour).padStart(2, '0')}:00 · ${hoveredHourItem.count} 次 · 通过率 ${fmtPct(hoveredHourItem.passRate)}`
              : peakHours.length > 0
                ? `高频时段：${peakHours.join(' / ')}`
                : '暂无时段记录'}
          </span>
        </div>

        <div className="stats-bar-chart hourly" role="img" aria-label="24 小时复习量分布">
          {stats.hourly.map((h) => {
            const hPct = h.count > 0 ? Math.max(6, Math.round((h.count / maxHour) * 100)) : 0;
            const isPeak = h.count === maxHour && h.count > 0;
            return (
              <div
                key={h.hour}
                className={`stats-bar-col${hoverHour === h.hour ? ' active' : ''}`}
                onMouseEnter={() => setHoverHour(h.hour)}
                onMouseLeave={() => setHoverHour(null)}
              >
                <div className="stats-bar-track">
                  <div
                    className={`stats-bar-fill${isPeak ? ' accent' : ''}`}
                    style={{ height: `${hPct}%` }}
                  />
                </div>
                <span className="stats-bar-axis">
                  {h.hour % 3 === 0 ? String(h.hour).padStart(2, '0') : ''}
                </span>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
