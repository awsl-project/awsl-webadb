import { expect, test } from "bun:test";
import { TouchGesture } from "../src/web/lib/touch-gesture";

function setup() {
  const sent: string[] = [];
  const link = { up: true };
  const gesture = new TouchGesture(
    10, 10, 0,
    (action) => link.up && sent.push(`live ${action}`) > 0,
    (action, x, y) => void sent.push(`post ${action} ${x},${y}`),
  );
  return { sent, link, gesture };
}

test("a drag that loses its connection starts again with a finger down and keeps one path", () => {
  const { sent, link, gesture } = setup();
  gesture.move(10, 50, 1);
  link.up = false;
  gesture.move(10, 90, 2);
  gesture.move(10, 200, 3);
  // A connection that comes back must not get part of this gesture.
  link.up = true;
  gesture.move(10, 300, 4);
  gesture.end(false, 10, 300, 5);
  expect(sent).toEqual([
    "live 0", "live 2", "post 0 10,90", "post 2 10,200", "post 2 10,300", "post 1 10,300",
  ]);
});

test("a gesture cut off right before its end is cancelled instead of becoming a tap", () => {
  const lost = setup();
  lost.link.up = false;
  lost.gesture.end(false, 10, 10, 1);
  expect(lost.sent).toEqual(["live 0", "post 3 10,10"]);

  const short = setup();
  short.link.up = false;
  short.gesture.move(10, 90, 1);
  short.gesture.end(false, 10, 95, 2);
  expect(short.sent).toEqual(["live 0", "post 0 10,90", "post 3 10,95"]);
});

test("without a connection the whole gesture uses requests", () => {
  const sent: number[] = [];
  const gesture = new TouchGesture(1, 1, 0, () => false, (action) => void sent.push(action));
  gesture.move(1, 2, 1);
  gesture.end(false, 1, 2, 2);
  expect(sent).toEqual([0, 2, 1]);
});
