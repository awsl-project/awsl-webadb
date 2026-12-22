const DOWN = 0;
const UP = 1;
const MOVE = 2;
const CANCEL = 3;
/** Android treats a finger that moved less than about this many display pixels as a tap. */
const TAP_DISTANCE = 48;

/**
 * One finger from down to up. It uses the live touch connection while that works and never mixes
 * the two ways of sending: once it falls back to requests, it stays there.
 */
export class TouchGesture {
  private restarted?: [x: number, y: number];
  live: boolean;

  constructor(
    x: number,
    y: number,
    time: number,
    /** Returns false when the connection is not available. */
    private readonly sendLive: (action: number, x: number, y: number, time: number) => boolean,
    private readonly request: (action: number, x: number, y: number) => void,
  ) {
    this.live = sendLive(DOWN, x, y, time);
    if (!this.live) request(DOWN, x, y);
  }

  move(x: number, y: number, time: number) {
    if (this.live) {
      if (this.sendLive(MOVE, x, y, time)) return;
      // The phone cancels a gesture whose connection broke: put the finger down again here.
      this.live = false;
      this.restarted = [x, y];
      this.request(DOWN, x, y);
      return;
    }
    this.request(MOVE, x, y);
  }

  end(cancelled: boolean, x: number, y: number, time: number) {
    const action = cancelled ? CANCEL : UP;
    if (this.live) {
      if (!this.sendLive(action, x, y, time)) this.request(CANCEL, x, y);
      return;
    }
    // A drag that was picked up again and barely moved must not end as a tap.
    const tap =
      this.restarted && Math.hypot(x - this.restarted[0], y - this.restarted[1]) < TAP_DISTANCE;
    this.request(tap ? CANCEL : action, x, y);
  }
}
