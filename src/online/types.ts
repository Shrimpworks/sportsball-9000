// Contract between the Play Online session (lead: src/online/*) and its screens (worker C: src/ui/online.ts).
// The session owns the state machine and pushes ONE OnlineView per frame (cheap, idempotent; the UI patches
// the DOM in place). The UI never talks to the network: it only calls OnlineActions.

import type { Difficulty, Team } from '../game/types';
import type { LobbyInput } from '../ui/lobby';
import type { StatRow } from '../ui/screens';

/** Player-facing problems (no dev text). `secondsLeft` counts down locally in the session. */
export type OnlineProblem =
  /** The code was refused (bad format or the relay rejected it). */
  | { kind: 'bad-code'; code: string }
  /** Both seats are taken (a third person; also the generic answer of an older relay). */
  | { kind: 'room-full' }
  /** A match is being played in that room right now. */
  | { kind: 'in-match' }
  /** Nobody hosts that code (a typo, or the room closed). */
  | { kind: 'room-not-found'; code: string }
  /** The match in that room is over (a new person cannot join a finished room). */
  | { kind: 'match-ended' }
  /** The relay limited this address (HTTP 429): too many attempts in a short time. */
  | { kind: 'rate-limited' }
  /** "Couldn’t reach the game server. Check your internet connection, then try again." + Try again. */
  | { kind: 'unreachable' }
  /** Our connection dropped mid-match: "Reconnecting… N s left". */
  | { kind: 'reconnecting'; secondsLeft: number }
  /** Reconnect window ran out: "Connection lost: match forfeited". */
  | { kind: 'forfeit-loss' }
  /** Opponent dropped: "Opponent disconnected. They have N s to reconnect." */
  | { kind: 'peer-gone'; secondsLeft: number }
  /** Opponent never came back: "You win by forfeit". */
  | { kind: 'forfeit-win' }
  /** "Your game version differs from your opponent. Refresh to update." */
  | { kind: 'version' }
  /** Free-tier protection: the daily match cap is reached or the server is full. "Servers busy, try again later." */
  | { kind: 'busy' }
  /** The room sat in the lobby too long (3 min) and was closed. */
  | { kind: 'room-timeout' }
  /** Both clients disagreed and could not resync; the match was cancelled. */
  | { kind: 'aborted' };

export type ConnectionQuality = 'unknown' | 'good' | 'fair' | 'poor';

/** In-match overlay (badge, connection indicator, banners) drawn over the normal court + HUD. */
export type OnlineHud = {
  room: string;
  side: Team;
  /** Round-trip estimate in ms (null until measured). good < 80, fair < 160, else poor. */
  rttMs: number | null;
  quality: ConnectionQuality;
  /** 'silent' = the relay is neutral-filling the opponent ("Opponent not responding…"); 'gone' = socket lost. */
  opponent: 'ok' | 'silent' | 'gone';
  /** false => show "Click the game to give it focus" (keys are ignored until then). */
  hasFocus: boolean;
};

export type OnlineResultView = {
  /** Which seat YOU are (headline is from your point of view). */
  side: Team;
  score: Record<Team, number>;
  /** Reuse of the solo result table. */
  rows: StatRow[];
  /** Rematch handshake: idle = nobody clicked; waiting = you clicked; opponent-ready = they clicked first. */
  rematch: 'idle' | 'waiting' | 'opponent-ready';
  /** The opponent left the room: no rematch possible, show "Opponent left the room". */
  opponentLeft: boolean;
  /**
   * Our own link to the room: ok; reconnecting = our socket dropped and the result screen is reconnecting (Rematch
   * waits); closed = the room is gone (it closed or was reset while we were away), so no rematch is possible.
   */
  connection: 'ok' | 'reconnecting' | 'closed';
  /** Match ended by forfeit (winner is the side that stayed). */
  forfeit: boolean;
};

export type OnlineView =
  | { kind: 'hidden' }
  /** Host a room / Join a room / Back. `chromiumNotice` is always true for now. */
  | { kind: 'menu'; chromiumNotice: boolean }
  /** Code entry. `code` is what the field holds; `error` is the inline message; `busy` while connecting. */
  | { kind: 'join'; code: string; error: string | null; busy: boolean }
  /** Waiting room, ready-up, 3-2-1: pass `input` to lobbyModel() / mountLobby() from src/ui/lobby.ts. */
  | { kind: 'lobby'; input: LobbyInput; /** Who created the room (the host sees How to play once per session). */ role: 'host' | 'guest' }
  | { kind: 'match'; hud: OnlineHud }
  | { kind: 'result'; result: OnlineResultView }
  | { kind: 'problem'; problem: OnlineProblem };

export interface OnlineActions {
  /** Menu: create a room and go to the lobby. `aiLevel` (host's choice, default pro) is the AI level of the other 8 athletes. */
  host(aiLevel?: Difficulty): void;
  /** Menu: open the code-entry screen. */
  openJoin(): void;
  /** Join screen: the field's raw text (parse with parseJoinInput from src/net/room-code.ts for live validation). */
  join(rawText: string): void;
  /** Menu -> landing, join -> menu. */
  back(): void;
  /** Problem screens' "Back to menu": leave any room and show the Play Online menu (not the landing screen). */
  menu(): void;
  /** Problem screen "Retry" (unreachable). */
  retry(): void;
  /** Lobby: toggle ready (only while the lobby phase is 'readyup'). */
  ready(next: boolean): void;
  /** Result: click Rematch (both players must; once both have, the rematch counts down and starts by itself). */
  rematch(): void;
  /** Result, lobby, problem screens: leave the room and return to the landing screen. */
  leave(): void;
}

export interface OnlineUi {
  setView(view: OnlineView): void;
  destroy(): void;
}
