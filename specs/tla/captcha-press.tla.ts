// One press on an attached session (src/captcha-session.ts, dragFrom): measure the element under the point, sync,
// then drag from that element. Each await is a gap in which the person can scroll or the page can change.
// Positions are vertical: page = viewport + scrolled. The widget's top is at page 1, the wanted spot at page 2.
type Step = "idle" | "measured" | "synced" | "pressed" | "refused"
let step: Step = "idle"
let scrolled: 0 | 1 = 0
let frame: 1 | 2 = 1
let fresh = false
let personActed = false

let measuredFrame: 1 | 2 = 1
let offset = 0
let pressedFrame: 0 | 1 | 2 = 0
let pressedSpot = 0

// anchorAt: the element, its offset to the point and the frame's src are read in one evaluate.
export function measure() {
  if (step !== "idle") return
  const pointInViewport = 2 - scrolled
  const topInViewport = 1 - scrolled
  offset = pointInViewport - topInViewport
  measuredFrame = frame
  step = "measured"
}

// session.cooperate("sync") before the drag.
export function sync() {
  if (step !== "measured") return
  fresh = true
  step = "synced"
}

// session.drag: the extension checks `expect`, refuses a stale context, then presses at element + offset.
export function drag() {
  if (step !== "synced") return
  if (frame !== measuredFrame) {
    step = "refused"
    return
  }
  // Nothing was sent: sync again and press the same element (PRESS_ATTEMPTS bounds it in the code).
  if (!fresh) {
    step = "measured"
    return
  }
  const topInViewport = 1 - scrolled
  pressedSpot = topInViewport + offset + scrolled
  pressedFrame = frame
  step = "pressed"
}

// The person scrolls the task tab; their input makes the agent's context stale.
export function personScrolls() {
  if (personActed) return
  personActed = true
  scrolled = scrolled === 0 ? 1 : 0
  fresh = false
}

// Another extension or the page itself changes something else.
export function pageChanges() {
  fresh = false
}

// The provider replaces the challenge: a new frame src, with no input from the person.
export function pageSwapsFrame() {
  if (frame !== 1) return
  frame = 2
}

export const pressStaysInTheMeasuredFrame = () => step !== "pressed" || pressedFrame === measuredFrame
export const pressLandsOnTheMeasuredSpot = () => step !== "pressed" || pressedSpot === 2
