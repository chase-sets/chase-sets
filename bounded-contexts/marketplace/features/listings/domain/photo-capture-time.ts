import { z } from "zod";

const captureTime = z.iso.datetime();

/** An accepted Offer records when its Listing's photos were taken, and its record takes a UTC date and time only. */
export function isPhotoCaptureTime(value: string): boolean {
  return captureTime.safeParse(value).success;
}
