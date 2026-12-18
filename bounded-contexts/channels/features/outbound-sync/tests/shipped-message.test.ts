import { describe, expect, it, vi } from "vitest";
import {
  defaultShippedMessageTemplate,
  renderShippedMessage,
  validateShippedMessageTemplate,
} from "../domain/shipped-message";
import { renderTrackingWriteBackShippedMessage } from "../read-model/tracking-writeback-projection";

describe("shipped-message rendering", () => {
  it("renders the exact public URL once", () => {
    const url = "https://track.easypost.com/track/v1/trk_1";
    expect(renderShippedMessage({ enabled: true, template: defaultShippedMessageTemplate }, url)).toEqual({
      message: `Your order has shipped. Track it here: ${url}`,
      reason: "sent",
    });
  });
  it("allows a 400-character template when the rendered message remains within 512", () => {
    const template = "x".repeat(386) + "{trackingLink}";
    const url = "https://track.easypost.com/track/v1/trk_1";
    expect(renderShippedMessage({ enabled: true, template }, url).message).toContain(url);
  });
  it("fails closed when disabled or tracking is unavailable", () => {
    expect(renderShippedMessage({ enabled: false, template: defaultShippedMessageTemplate }, "https://x")).toEqual({
      message: null,
      reason: "disabled",
    });
    expect(renderShippedMessage({ enabled: true, template: defaultShippedMessageTemplate }, null)).toEqual({
      message: null,
      reason: "tracking-url-unavailable",
    });
    expect(() =>
      renderShippedMessage(
        { enabled: true, template: "x".repeat(386) + "{trackingLink}" },
        `https://track.easypost.com/${"x".repeat(500)}`,
      ),
    ).toThrow();
  });
  it("rejects markup and unknown or repeated placeholders", () => {
    expect(() => validateShippedMessageTemplate("<b>{trackingLink}</b>")).toThrow();
    expect(() => validateShippedMessageTemplate("{orderNumber} {trackingLink}")).toThrow();
    expect(() => validateShippedMessageTemplate("{trackingLink} {trackingLink}")).toThrow();
    expect(() => validateShippedMessageTemplate(" ")).toThrow();
    expect(() => validateShippedMessageTemplate("{trackingLink}".repeat(513))).toThrow();
    expect(() => validateShippedMessageTemplate("{trackingLink}")).not.toThrow();
    expect(() => validateShippedMessageTemplate("Track {trackingLink} {")).toThrow();
    expect(() => validateShippedMessageTemplate("Track {trackingLink}}")).toThrow();
    expect(() => validateShippedMessageTemplate("Track {trackingLin}")).toThrow();
    expect(() => validateShippedMessageTemplate("{{".repeat(199))).toThrow();
  });

  it("fails closed for invalid stored templates and rendered overflow", async () => {
    const db = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ enabled: true, template: "{trackingLink}" + "{" }] }),
    };
    await expect(
      renderTrackingWriteBackShippedMessage(db, "conn_1", "order_1", "https://track.easypost.com/track/v1/trk_1"),
    ).resolves.toBeNull();
    const overflow = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ enabled: true, template: "x".repeat(386) + "{trackingLink}" }] }),
    };
    await expect(
      renderTrackingWriteBackShippedMessage(
        overflow,
        "conn_1",
        "order_1",
        `https://track.easypost.com/${"x".repeat(500)}`,
      ),
    ).resolves.toBeNull();
  });

  it("suppresses a second message after an uncertain or applied attempt", async () => {
    const db = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ operation_id: "prior" }] }),
    };
    await expect(
      renderTrackingWriteBackShippedMessage(db, "conn_1", "order_1", "https://track.easypost.com/track/v1/trk_1"),
    ).resolves.toBeNull();
    expect(db.query).toHaveBeenCalledTimes(2);
  });
});
