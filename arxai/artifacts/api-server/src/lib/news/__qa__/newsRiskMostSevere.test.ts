// Both news-risk scorers judge every relevant event and keep the MOST SEVERE
// verdict, so a minor or already-passed event can never hide a major release.
//
// 1. lib/news/calendar/newsRiskScorer (scanner, market brain, timing brain,
//    watchlists, selected market) took the NEAREST event first: a LOW event 2m
//    away hid a HIGH release 10m away — no block, "proceed with caution".
// 2. @workspace/domain/news-risk (trade-plan validation, News Risk report) took
//    the MOST IMPACTFUL event first: a HIGH release 20m ago (outside its window)
//    hid a HIGH release 45m ahead, and a HIGH release 10h out hid a MEDIUM
//    release 5m ahead — both read CLEAR.
//
// Run: pnpm --filter @workspace/api-server run test:news-risk-fabrication
import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreNewsRisk } from "../calendar/newsRiskScorer.js";
import type { EconomicEvent } from "../calendar/economicEvents.js";
import { scoreNewsRisk as scoreDomainNewsRisk, type EconomicEventInput } from "@workspace/domain/news-risk";

const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const at = (min: number, base = Date.now()) => new Date(base + min * 60_000).toISOString();

function ev(title: string, impact: EconomicEvent["impact"], min: number): EconomicEvent {
  return {
    id: title, title, country: "United States", currency: "USD", impact,
    actual: null, forecast: null, previous: null, eventTime: at(min),
    affectedMarkets: [], source: "fixture", timePrecision: "exact",
  };
}

let nextId = 1;
function dev(eventName: string, impactLevel: EconomicEventInput["impactLevel"], min: number): EconomicEventInput {
  return { id: nextId++, eventName, currency: "USD", impactLevel, eventTimeIso: at(min, NOW) };
}

test("scanner scorer: a LOW event 2m away does not hide a HIGH release 10m away", () => {
  const r = scoreNewsRisk("EURUSD", [ev("Redbook", "low", 2), ev("CPI", "high", 10)]);
  assert.equal(r.blockTrading, true);
  assert.equal(r.riskLevel, "high");
  assert.equal(r.upcomingEvent?.title, "CPI");
  assert.equal(r.minutesUntilEvent, 10);
  assert.match(r.reason, /HIGH impact CPI in 10m — trading blocked for EURUSD/);
});

test("scanner scorer: a MEDIUM event 20m away does not hide a HIGH release 60m away", () => {
  const r = scoreNewsRisk("EURUSD", [ev("Housing Starts", "medium", 20), ev("FOMC", "high", 60)]);
  assert.equal(r.blockTrading, false);
  assert.equal(r.riskLevel, "medium");
  assert.equal(r.upcomingEvent?.title, "FOMC");
});

test("scanner scorer: equal verdicts keep the nearest event (unchanged countdown)", () => {
  const r = scoreNewsRisk("EURUSD", [ev("Redbook", "low", 40), ev("Mortgage Apps", "low", 5)]);
  assert.equal(r.riskLevel, "low");
  assert.equal(r.minutesUntilEvent, 5);
  assert.equal(r.upcomingEvent?.title, "Mortgage Apps");
});

test("scanner scorer: a date-only event still never drives the verdict", () => {
  const dateOnly = { ...ev("Unscheduled", "high", 5), timePrecision: "date" as const };
  const r = scoreNewsRisk("EURUSD", [dateOnly]);
  assert.equal(r.blockTrading, false);
  assert.equal(r.upcomingEvent, null);
});

test("trade-plan scorer: a HIGH release 20m ago does not hide a HIGH release 45m ahead", () => {
  const r = scoreDomainNewsRisk({ symbol: "EURUSD", nowMs: NOW, events: [dev("Retail Sales", "HIGH", -20), dev("GDP", "HIGH", 45)] });
  assert.equal(r.riskLevel, "HIGH_RISK");
  assert.equal(r.event?.eventName, "GDP");
  assert.equal(r.timeUntilEventMinutes, 45);
});

test("trade-plan scorer: a HIGH release 10h out does not hide a MEDIUM release 5m ahead", () => {
  const r = scoreDomainNewsRisk({ symbol: "EURUSD", nowMs: NOW, events: [dev("Payrolls", "HIGH", 600), dev("Jobless Claims", "MEDIUM", 5)] });
  assert.equal(r.riskLevel, "CAUTION");
  assert.equal(r.event?.eventName, "Jobless Claims");
});

test("trade-plan scorer: a CRITICAL event still wins over a HIGH release window (unchanged)", () => {
  const r = scoreDomainNewsRisk({ symbol: "EURUSD", nowMs: NOW, events: [dev("CPI", "HIGH", 5), dev("FOMC", "CRITICAL", 300)] });
  assert.equal(r.riskLevel, "NO_TRADE_WINDOW");
  assert.equal(r.blockTrading, true);
  assert.equal(r.event?.eventName, "FOMC");
  assert.equal(r.criticalHold, true);
});

test("trade-plan scorer: when nothing is in a window it still reports the most impactful event (unchanged)", () => {
  const r = scoreDomainNewsRisk({ symbol: "EURUSD", nowMs: NOW, events: [dev("Redbook", "LOW", 3), dev("Payrolls", "HIGH", 600)] });
  assert.equal(r.riskLevel, "CLEAR");
  assert.equal(r.event?.eventName, "Payrolls");
});
