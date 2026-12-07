const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const SUITS = ['♣', '♦', '♥', '♠'];
const AVATAR_COLORS = ['#3f7f63', '#7a5c3e', '#4a6a8a', '#7a4a5e', '#5e6a3a', '#5a4a7a'];

function avatarColor(playerId) {
  const id = String(playerId || '');
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

const STREET_NAMES = {
  preflop: '翻牌前',
  flop: '翻牌',
  turn: '转牌',
  river: '河牌',
  complete: '本手结束',
};

function chips(value) {
  const number = Math.max(0, Math.round(value || 0));
  return String(number).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function shortName(name) {
  const text = String(name || '');
  return text.length > 3 ? text.slice(0, 3) : text;
}

function cardView(card) {
  const rank = (card >> 2) + 2;
  const suit = card & 3;
  return {
    value: card,
    text: RANKS[rank - 2] || '?',
    suit: SUITS[suit] || '',
    red: suit === 1 || suit === 2,
  };
}

/**
 * 把服务端的 TableView 摊平成界面直接能用的字段。
 * 视图只负责展示，任何规则判断都不放在这里——服务端已经算好了。
 */
function present(view) {
  const meSeat = view.you.seat;

  const seats = (view.seats || []).map(function (seat) {
    return {
      seat: seat.seat,
      playerId: seat.playerId,
      nickname: seat.nickname,
      initial: String(seat.nickname || '?').slice(0, 1),
      avatarColor: avatarColor(seat.playerId),
      stack: seat.stack,
      stackText: chips(seat.stack),
      committed: seat.committed || 0,
      streetCommitted: seat.streetCommitted || 0,
      folded: seat.folded,
      allIn: seat.allIn,
      lastAction: seat.lastAction || null,
      sittingOut: seat.sittingOut,
      left: !!seat.left,
      buyInTotal: seat.buyInTotal || 0,
      acting: view.actingSeat === seat.seat,
      cards: (seat.cards || []).map(cardView),
      bestCards: seat.bestCards || null,
      hidden: !seat.cards,
      hasCards: (seat.cardsCount || 0) > 0,
      isMe: seat.seat === meSeat,
    };
  });

  const others = seats.filter(function (seat) {
    return !seat.isMe;
  });
  const mine = seats.filter(function (seat) {
    return seat.isMe;
  })[0] || null;

  const pausedBy = view.pausedBy || '';
  const pausedSeat = pausedBy
    ? seats.filter(function (seat) {
        return seat.playerId === pausedBy;
      })[0]
    : null;
  const pausedByName = pausedSeat ? pausedSeat.nickname : '';

  // 环形桌：自己永远在正下方，其余玩家按座位顺序顺时针排布。
  const live = !!view.street && view.street !== 'complete';
  if (live && view.buttonSeat >= 0 && view.smallBlindSeat === undefined) {
    console.warn('[dp] 服务端未返回盲注座位字段，请重新部署服务端');
  }
  const selfIndex = seats.findIndex(function (seat) {
    return seat.isMe;
  });
  const start = selfIndex >= 0 ? selfIndex : 0;
  const rotated = seats.slice(start).concat(seats.slice(0, start));
  const count = rotated.length || 1;
  // 人越多座位越挤，整体缩小一点，避免互相压住。
  const scale = count >= 9 ? 0.76 : count >= 7 ? 0.84 : count >= 5 ? 0.92 : 1;

  rotated.forEach(function (seat, index) {
    const angle = ((90 + (360 / count) * index) * Math.PI) / 180;
    const x = 50 + 38 * Math.cos(angle);
    const y = 50 + 36 * Math.sin(angle);
    seat.style =
      'left:' +
      x.toFixed(1) +
      '%;top:' +
      y.toFixed(1) +
      '%;transform:translate(-50%,-50%) scale(' +
      scale +
      ')';
    seat.isDealer = live && view.buttonSeat >= 0 && seat.seat === view.buttonSeat;
    seat.isSB = live && seat.seat === view.smallBlindSeat;
    seat.isBB = live && seat.seat === view.bigBlindSeat;
    seat.angle = angle;
  });

  // 本轮操作列表：一行一个人，替代桌面上的筹码堆。

  const showdown =
    view.result !== null && view.result.type === 'showdown' && view.street === 'complete';
  const winnerIds = {};
  const winValues = {};
  if (showdown && view.result) {
    (view.result.pots || []).forEach(function (pot) {
      (pot.winners || []).forEach(function (winner) {
        winnerIds[winner.playerId] = true;
      });
    });
    seats.forEach(function (seat) {
      if (winnerIds[seat.playerId] && seat.bestCards) {
        seat.bestCards.forEach(function (card) {
          winValues[card] = true;
        });
      }
    });
  }

  // 老服务端不返回 bestCards 时不做高亮，避免把所有牌都误判成"输家"。
  const highlight = showdown && Object.keys(winValues).length > 0;

  seats.forEach(function (seat) {
    seat.winner = highlight && !!winnerIds[seat.playerId];
    seat.loser = highlight && !seat.winner && seat.cards.length > 0;
    seat.handLabel =
      highlight && view.result && view.result.hands
        ? view.result.hands[seat.playerId] || ''
        : '';
    seat.cards.forEach(function (card) {
      card.win = seat.winner && !!winValues[card.value];
      card.dim = highlight && !card.win;
    });
  });

  const board = (view.board || []).map(function (card) {
    const item = cardView(card);
    item.win = highlight && !!winValues[card];
    item.dim = highlight && !item.win;
    return item;
  });
  const emptySlots = [];
  for (let index = board.length; index < 5; index += 1) emptySlots.push(index);

  const legal = view.you.actions || null;
  const myTurn = legal !== null;
  const isHost = view.hostId === view.you.playerId;
  const liveHand = !!view.street && view.street !== 'complete';
  const currentBetText = liveHand && view.currentBet > 0 ? chips(view.currentBet) : '';

  // 旁观者：本手结束后可以入座（先找第一个空位）。
  const spectator = view.you.seat === null;
  const occupied = {};
  (view.seats || []).forEach(function (seat) {
    occupied[seat.seat] = true;
  });
  let freeSeat = -1;
  for (let index = 0; index < view.config.maxSeats; index += 1) {
    if (!occupied[index]) {
      freeSeat = index;
      break;
    }
  }
  const canTakeSeat = spectator && !liveHand && freeSeat >= 0;
  const actingSeat = (view.seats || []).filter(function (seat) {
    return seat.seat === view.actingSeat;
  })[0];

  let hint = '';
  let turnText = '';
  let turnShort = '';

  if (myTurn) {
    turnText = '轮到你行动';
    turnShort = '你的回合';
  } else if (actingSeat) {
    const name = shortName(actingSeat.nickname);
    turnText = '轮到 ' + name;
    turnShort = name + ' 行动中';
  }

  if (!myTurn) {
    if (spectator) {
      if (liveHand) hint = '牌局进行中，本手结束后可入座';
      else if (freeSeat < 0) hint = '牌桌已满，等待空位';
      else hint = '点击下方按钮入座';
    } else if (actingSeat) {
      hint = '轮到 ' + shortName(actingSeat.nickname);
    } else if (view.needPlayers) {
      hint = '人数不足，牌局暂停';
    } else if (view.status === 'waiting') {
      hint = '等待房主开局';
    }
  }

  let resultText = '';
  if (view.result) {
    const names = {};
    (view.seats || []).forEach(function (seat) {
      names[seat.playerId] = seat.nickname;
    });

    const lines = [];
    (view.result.pots || []).forEach(function (pot) {
      (pot.winners || []).forEach(function (winner) {
        const name = names[winner.playerId] || '玩家';
        const mark = winner.playerId === view.you.playerId ? '（你）' : '';
        lines.push('🏆 ' + name + mark + ' 赢得 ' + chips(winner.amount));
      });
    });
    resultText = lines.join('\n');
  }

  return {
    players: rotated,
    others: others,
    mine: mine,
    board: board,
    emptySlots: emptySlots,
    potText: chips(view.pot),
    streetText: STREET_NAMES[view.street] || '等待开局',
    blindText: view.config.smallBlind + '/' + view.config.bigBlind,
    smallBlindText: String(view.config.smallBlind),
    bigBlindText: String(view.config.bigBlind),
    handNo: view.handNo,
    myTurn: myTurn,
    legal: legal || { canCheck: false, canCall: false, callAmount: 0, canRaise: false, canBet: false },
    canRaise: !!(legal && (legal.canRaise || legal.canBet)),
    canStart:
      isHost &&
      view.status === 'waiting' &&
      (!view.street || view.street === 'complete') &&
      !view.needPlayers &&
      !view.pausedBy,
    canTakeSeat: canTakeSeat,
    freeSeat: freeSeat,
    spectator: spectator,
    canResume: !!view.pausedBy && !spectator,
    isHost: isHost,
    waiting: others.length === 0,
    pausedBy: pausedBy,
    pausedByName: pausedByName,
    currentBetText: currentBetText,
    callText: chips(legal ? legal.callAmount : 0),
    hint: hint,
    turnText: turnText,
    turnShort: turnShort,
    resultText: view.street === 'complete' ? resultText : '',
    deadline: view.deadline || 0,
  };
}

module.exports = {
  present: present,
  chips: chips,
  cardView: cardView,
};
