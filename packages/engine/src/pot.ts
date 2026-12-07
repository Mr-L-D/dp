/**
 * 边池计算：把每个玩家的总投入拆成若干层，每层对应一个可竞争的底池。
 *
 * 例：A 投入 100、B 投入 300、C 投入 300
 *   - 第 1 层 100 × 3 人 = 300，A/B/C 都能争
 *   - 第 2 层 200 × 2 人 = 400，只有 B/C 能争
 * 已弃牌玩家的筹码留在池里，但不再有资格分。
 */

export interface PotContributor {
  readonly id: string;
  readonly committed: number;
  readonly folded: boolean;
}

export interface Pot {
  readonly amount: number;
  readonly eligible: readonly string[];
}

export function buildPots(players: readonly PotContributor[]): Pot[] {
  const levels = [...new Set(players.map((player) => player.committed).filter((amount) => amount > 0))]
    .sort((a, b) => a - b);

  const pots: Pot[] = [];
  let previous = 0;

  for (const level of levels) {
    const contributors = players.filter((player) => player.committed >= level);
    const amount = (level - previous) * contributors.length;
    previous = level;

    const eligible = contributors.filter((player) => !player.folded).map((player) => player.id);
    if (eligible.length === 0) {
      throw new Error(`底池第 ${level} 层没有可分配的玩家，说明投入记录有误`);
    }

    const last = pots[pots.length - 1];
    if (last !== undefined && sameIds(last.eligible, eligible)) {
      pots[pots.length - 1] = { amount: last.amount + amount, eligible: last.eligible };
    } else {
      pots.push({ amount, eligible });
    }
  }

  return pots;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}
