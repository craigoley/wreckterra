import { expect, it } from "vitest"
import { changesSince } from "../../e2e/play/compare"
import type { PlayReport, PlaySession } from "../../e2e/play/recorder"

const play = (facts: PlaySession["facts"], finished = true) =>
  ({ sessions: [{ name: "phone", finished, facts }] }) as unknown as PlayReport

it("says when a fact that never moved has moved", () => {
  const earlier = Array.from({ length: 5 }, () => play({ "arena in view": "45%" }))
  expect(changesSince(earlier, play({ "arena in view": "45%" }))).toEqual([])
  expect(changesSince(earlier, play({ "arena in view": "30%" }))).toEqual([
    'phone: "arena in view" is 30%. It was 45% in each of the last 5 plays of main.',
  ])
  expect(changesSince(earlier, play({ "arena in view": "45%" }, false))).toEqual([
    'phone: "got to the end" is false. It was true in each of the last 5 plays of main.',
  ])
})

it("takes the spread of the same game into account before it calls a number new", () => {
  const earlier = [3, 7, 5, 6, 9].map((caught) => play({ caught }))
  expect(changesSince(earlier, play({ caught: 1 }))).toEqual([])
  expect(changesSince(earlier, play({ caught: 15 }))).toEqual([])
  expect(changesSince(earlier, play({ caught: 30 }))).toEqual(['phone: "caught" is 30. It was between 3 and 9 in the last 5 plays of main.'])
})

it("stays silent about words that differ from play to play, a new fact and too few plays", () => {
  const earlier = ["won", "lost", "won", "won", "lost"].map((result) => play({ result }))
  expect(changesSince(earlier, play({ result: "drew", fresh: 1 }))).toEqual([])
  expect(changesSince(earlier.slice(0, 4).map(() => play({ steady: 1 })), play({ steady: 2 }))).toEqual([])
})

it("says when a fact or a whole walk is gone, but not when it was not always there", () => {
  const earlier = Array.from({ length: 5 }, () => play({ "bots left": 0 }))
  expect(changesSince(earlier, play({}))).toEqual(['phone: "bots left" is missing. It was in each of the last 5 plays of main.'])
  expect(changesSince(earlier, { sessions: [] } as unknown as PlayReport)).toEqual(["phone: was not played. It was in each of the last 5 plays of main."])
  expect(changesSince([...earlier, play({})], play({}))).toEqual([])
})

it("says when a number has become something else", () => {
  const earlier = [3, 7, 5, 6, 9].map((caught) => play({ caught }))
  expect(changesSince(earlier, play({ caught: "none" }))).toEqual(['phone: "caught" is none. It was between 3 and 9 in the last 5 plays of main.'])
})
