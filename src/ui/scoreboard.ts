import { DEFAULT_BALANCE_CONFIG } from '../engine/balance';
import type { GameSnapshot } from '../engine/types';

export interface ScoreboardCallbacks {
  onRematchSame: () => void;
  onRematchNewSeed: () => void;
  onBackToLobby: () => void;
  onDismissInspect: () => void;
}

export function createScoreboardModal(
  snapshot: GameSnapshot,
  callbacks: ScoreboardCallbacks,
): HTMLElement {
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';

  const card = document.createElement('div');
  card.className = 'modal-card modal-scoreboard';

  const winnerTeam = snapshot.teamStats.find((t) => t.teamId === snapshot.winnerTeamId);
  const accent = winnerTeam?.color ?? '#94a3b8';

  const reasonText =
    snapshot.endReason === 'last_team_standing'
      ? '最后存活队伍获胜'
      : snapshot.endReason === 'timeout'
        ? '对局超时，按存活与战损裁定胜负'
        : '全员同归于尽，平局';

  const hero = document.createElement('div');
  hero.className = 'scoreboard-hero';
  hero.style.borderBottomColor = accent;
  hero.innerHTML = `
    <div>
      <div class="hero-kicker">MATCH COMPLETE · ${snapshot.mapName} · 耗时 ${snapshot.elapsedTime.toFixed(1)}s</div>
      <h2 style="color:${accent}">
        ${winnerTeam ? `🏆 ${winnerTeam.teamName} 获胜！` : '⚖️ 势均力敌 · 平局'}
      </h2>
      <p class="muted">${reasonText}</p>
    </div>
    <button class="btn btn-ghost btn-sm" data-action="inspect">👁 查看终局战场</button>
  `;
  hero.querySelector('[data-action="inspect"]')?.addEventListener('click', () => {
    backdrop.remove();
    callbacks.onDismissInspect();
  });
  card.appendChild(hero);

  // Team Summary Strip
  const sortedTeams = [...snapshot.teamStats].sort((a, b) => {
    if (a.teamId === snapshot.winnerTeamId) return -1;
    if (b.teamId === snapshot.winnerTeamId) return 1;
    if (a.aliveTanks !== b.aliveTanks) return b.aliveTanks - a.aliveTanks;
    return (b.eliminatedAt ?? 9999) - (a.eliminatedAt ?? 9999);
  });

  const teamRow = document.createElement('div');
  teamRow.className = 'score-team-grid';
  for (const ts of sortedTeams) {
    const isWin = ts.teamId === snapshot.winnerTeamId;
    const tCard = document.createElement('div');
    tCard.className = `score-team-card ${isWin ? 'winner' : ''}`;
    tCard.style.borderTopColor = ts.color;
    tCard.innerHTML = `
      <div class="st-head">
        <strong style="color:${ts.color}">${ts.teamName}</strong>
        <span>${isWin ? '胜者' : ts.eliminatedAt !== null ? `${ts.eliminatedAt.toFixed(1)}s 出局` : '存活'}</span>
      </div>
      <div class="st-metrics">
        <div><span>存活</span><strong>${ts.aliveTanks}/${ts.totalTanks}</strong></div>
        <div><span>击杀</span><strong>${ts.kills}</strong></div>
        <div><span>输出</span><strong>${Math.round(ts.damageDealtEnemy)}</strong></div>
        <div><span>友伤</span><strong class="${ts.damageDealtFriendly > 0 ? 'warn-text' : 'ok-text'}">${Math.round(ts.damageDealtFriendly)}</strong></div>
      </div>
    `;
    teamRow.appendChild(tCard);
  }
  card.appendChild(teamRow);

  // Detailed Per-Tank Table
  const tableWrap = document.createElement('div');
  tableWrap.className = 'score-table-wrap';
  const sortedTanks = [...snapshot.tankStats].sort(
    (a, b) => b.kills - a.kills || b.damageDealtEnemy - a.damageDealtEnemy,
  );

  const rowsHtml = sortedTanks
    .map((s) => {
      const acc = s.shotsFired > 0 ? Math.round((s.shotsHitEnemy / s.shotsFired) * 100) : 0;
      const avgMs = s.thinkCalls > 0 ? (s.totalThinkMs / s.thinkCalls).toFixed(3) : '0.000';
      const className = DEFAULT_BALANCE_CONFIG.classes[s.tankClass]?.name ?? s.tankClass;
      const ffClass = s.shotsHitFriendly > 0 || s.damageDealtFriendly > 0 ? 'warn-text' : 'ok-text';
      return `
        <tr>
          <td><span class="dot-inline" style="background:${s.teamColor}"></span>${s.tankName}</td>
          <td>${className}</td>
          <td><span class="pill-mini">${s.algorithmName}</span></td>
          <td>${s.alive ? '<span class="ok-text">存活</span>' : `${s.survivalTime.toFixed(1)}s`}</td>
          <td><strong>${s.kills}</strong>${s.friendlyKills > 0 ? ` <span class="warn-text">(-${s.friendlyKills}友)</span>` : ''}</td>
          <td>${Math.round(s.damageDealtEnemy)}</td>
          <td class="${ffClass}">${s.shotsHitFriendly}次 / ${Math.round(s.damageDealtFriendly)}</td>
          <td>${acc}% (${s.shotsHitEnemy}/${s.shotsFired})</td>
          <td>${s.powerUpsCollected}</td>
          <td class="mono">${avgMs}ms</td>
        </tr>
      `;
    })
    .join('');

  tableWrap.innerHTML = `
    <table class="score-table">
      <thead>
        <tr>
          <th>单位</th>
          <th>兵种</th>
          <th>控制算法</th>
          <th>状态</th>
          <th>击杀</th>
          <th>对敌伤害</th>
          <th>友军误伤</th>
          <th>命中率</th>
          <th>道具</th>
          <th>决策耗时</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  `;
  card.appendChild(tableWrap);

  // Footer
  const footer = document.createElement('div');
  footer.className = 'modal-footer';
  footer.innerHTML = `
    <button class="btn btn-ghost" data-action="lobby">← 返回大厅配置</button>
    <div class="btn-row">
      <button class="btn btn-outline" data-action="newseed">🎲 换随机种子再战</button>
      <button class="btn btn-primary" data-action="rematch">↻ 原阵容再来一局</button>
    </div>
  `;
  footer.querySelector('[data-action="lobby"]')?.addEventListener('click', () => {
    backdrop.remove();
    callbacks.onBackToLobby();
  });
  footer.querySelector('[data-action="newseed"]')?.addEventListener('click', () => {
    backdrop.remove();
    callbacks.onRematchNewSeed();
  });
  footer.querySelector('[data-action="rematch"]')?.addEventListener('click', () => {
    backdrop.remove();
    callbacks.onRematchSame();
  });
  card.appendChild(footer);

  backdrop.appendChild(card);
  return backdrop;
}
