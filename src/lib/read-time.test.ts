import { expect, it } from "vitest";

import { formatTime } from "@/state/store";
import { readTime } from "./read-time";

it.each([
  ["7:40", "07:40"], ["740", "07:40"], ["7:40 pm", "19:40"], ["19:40", "19:40"], ["오후 7:40", "19:40"],
  ["0740", "07:40"], ["1940", "19:40"], ["7.40", "07:40"], ["7", "07:00"], ["7pm", "19:00"], ["7:40PM", "19:40"], ["7:40 p.m.", "19:40"], ["740p", "19:40"],
  ["7:4", "07:04"], ["7:5 pm", "19:05"], ["오후 7시 5분", "19:05"], ["7시 5분", "07:05"], ["19:5", "19:05"], ["123", "01:23"],
  ["오전 7시", "07:00"], ["오후 7시 40분", "19:40"], ["12 am", "00:00"], ["12:30 AM", "00:30"], ["12pm", "12:00"], ["12", "12:00"], ["0:05", "00:05"], ["  9:00  ", "09:00"],
])("reads %s as %s", (text, time) => {
  expect(readTime(text)).toBe(time);
});

it.each(["", " ", "7:", "7.5", "7 5", "24:00", "24:5", "7:60", "13 am", "12345", "-7", "am", "soon", "7:40 today"])("reads no time in %j", (text) => {
  expect(readTime(text)).toBeNull();
});

it.each(["en", "ko"])("reads back every minute of the day as the app writes it in %s", (locale) => {
  for (let i = 0; i < 1440; i++) {
    const time = [Math.floor(i / 60), i % 60].map((part) => String(part).padStart(2, "0")).join(":");
    expect(readTime(formatTime(new Date(2026, 0, 4, 0, i).getTime(), locale))).toBe(time);
  }
});
