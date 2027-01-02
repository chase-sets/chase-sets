import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { PostageLabelProviderError } from "@chase-sets/postage-labels";
import {
  createEasyPostPostageLabelProvider,
  createEasyPostPostageWebhookGateway,
  easyPostLabelDocumentLocation,
  easyPostTrackingPublicUrl,
  verifyEasyPostWebhookSignature,
} from ".";

const sampleRequest = {
  subjectKind: "shipment" as const,
  subjectId: "shp_1",
  idempotencyKey: "shipment:shp_1:purchase-usps-label:initial",
  serviceLevel: "USPS_GROUND_ADVANTAGE",
  sender: {
    name: "Seller",
    street1: "1 Main St",
    city: "Austin",
    state: "TX",
    postalCode: "78701",
    country: "US",
  },
  recipient: {
    name: "Buyer",
    street1: "2 Market St",
    city: "Chicago",
    state: "IL",
    postalCode: "60601",
    country: "US",
  },
  package: {
    lengthInches: 7,
    widthInches: 5,
    heightInches: 1,
    weightOunces: 4,
  },
};

describe("EasyPost postage adapter", () => {
  it("accepts only EasyPost HTTPS tracker URLs", () => {
    expect(easyPostTrackingPublicUrl("https://track.easypost.com/track/v1/trk_1")).toBe(
      "https://track.easypost.com/track/v1/trk_1",
    );
    expect(easyPostTrackingPublicUrl("http://track.easypost.com/track/v1/1")).toBeNull();
    expect(easyPostTrackingPublicUrl("https://evil.example/track/v1/1")).toBeNull();
    expect(easyPostTrackingPublicUrl("https://track.easypost.com.evil.example/track/v1/1")).toBeNull();
  });
  it("verifies deliverable addresses through EasyPost delivery verification", async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.address.verify).toEqual(["delivery"]);
      expect(body.address.street1).toBe("2 Market St");

      return Response.json({
        id: "adr_provider_1",
        mode: "test",
        name: "Buyer",
        street1: "2 Market St",
        city: "Chicago",
        state: "IL",
        zip: "60601",
        country: "US",
        verifications: {
          delivery: {
            success: true,
            errors: [],
          },
        },
      });
    });
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: fetch as typeof globalThis.fetch,
    });

    const result = await provider.verifyAddress?.({ address: sampleRequest.recipient });

    expect(result).toMatchObject({
      providerName: "easypost",
      providerMode: "test",
      status: "verified",
      suggestedAddress: null,
      address: expect.objectContaining({ street1: "2 Market St" }),
    });
  });

  it("returns standardized suggestions when EasyPost corrects a deliverable address", async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        id: "adr_provider_1",
        mode: "test",
        name: "Buyer",
        street1: "2 W Market St",
        city: "Chicago",
        state: "IL",
        zip: "60601-1000",
        country: "US",
        verifications: {
          delivery: {
            success: true,
            errors: [],
          },
        },
      }),
    );
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: fetch as typeof globalThis.fetch,
    });

    const result = await provider.verifyAddress?.({ address: sampleRequest.recipient });

    expect(result).toMatchObject({
      status: "corrected",
      address: expect.objectContaining({ street1: "2 W Market St", postalCode: "60601-1000" }),
      suggestedAddress: expect.objectContaining({ street1: "2 W Market St", postalCode: "60601-1000" }),
    });
  });

  it("maps EasyPost delivery errors to undeliverable address verification", async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        id: "adr_provider_1",
        mode: "test",
        name: "Buyer",
        street1: "999 Missing St",
        city: "Chicago",
        state: "IL",
        zip: "60601",
        country: "US",
        verifications: {
          delivery: {
            success: false,
            errors: [{ code: "E.ADDRESS.NOT_FOUND", message: "Address does not exist." }],
          },
        },
      }),
    );
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: fetch as typeof globalThis.fetch,
    });

    const result = await provider.verifyAddress?.({
      address: { ...sampleRequest.recipient, street1: "999 Missing St" },
    });

    expect(result).toMatchObject({
      status: "undeliverable",
      messages: ["E.ADDRESS.NOT_FOUND: Address does not exist."],
    });
  });

  it("creates a parcel shipment, buys a USPS rate, and maps label metadata", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/shipments")) {
        const body = JSON.parse(String(init?.body));
        expect(body.shipment.reference).toBe("shipment:shp_1:purchase-usps-label:initial");
        expect(body.shipment.parcel).toMatchObject({
          length: 7,
          width: 5,
          height: 1,
          weight: 4,
        });
        expect(body.shipment.parcel).not.toHaveProperty("predefined_package");
        return Response.json({
          id: "shp_provider_1",
          mode: "test",
          rates: [
            {
              id: "rate_1",
              carrier: "USPS",
              service: "GroundAdvantage",
              rate: "4.99",
              currency: "USD",
            },
          ],
        });
      }

      return Response.json({
        id: "shp_provider_1",
        mode: "test",
        selected_rate: {
          id: "rate_1",
          carrier: "USPS",
          service: "GroundAdvantage",
          rate: "4.99",
          currency: "USD",
        },
        postage_label: {
          id: "pl_1",
          label_pdf_url: "https://labels.easypost.test/pl_1.pdf",
        },
        tracking_code: "940000000000000000",
        tracker: { public_url: "https://track.easypost.com/track/v1/trk_1" },
      });
    });
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: fetch as typeof globalThis.fetch,
    });

    const label = await provider.purchaseUspsLabel(sampleRequest);

    expect(label).toMatchObject({
      providerName: "easypost",
      providerMode: "test",
      providerShipmentId: "shp_provider_1",
      providerLabelId: "pl_1",
      providerRateId: "rate_1",
      carrierName: "USPS",
      trackingIdentifier: "940000000000000000",
      publicTrackingUrl: "https://track.easypost.com/track/v1/trk_1",
      postageAmountCents: 499,
    });
  });

  it("requests insurance in the buy body and keeps create options clean", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/shipments")) {
        const body = JSON.parse(String(init?.body));
        expect(body.shipment.options).toEqual({
          label_format: "PDF",
          delivery_confirmation: "SIGNATURE",
        });
        expect(body.shipment.options).not.toHaveProperty("insurance");
        return Response.json({
          id: "shp_provider_1",
          mode: "test",
          rates: [
            {
              id: "rate_1",
              carrier: "USPS",
              service: "GroundAdvantage",
              rate: "4.99",
              currency: "USD",
            },
          ],
        });
      }

      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({ rate: { id: "rate_1" }, insurance: "500.00" });
      return Response.json({
        id: "shp_provider_1",
        mode: "test",
        selected_rate: {
          id: "rate_1",
          carrier: "USPS",
          service: "GroundAdvantage",
          rate: "4.99",
          currency: "USD",
        },
        postage_label: {
          id: "pl_1",
          label_pdf_url: "https://labels.easypost.test/pl_1.pdf",
        },
        insurance: "500.00",
        tracker: { id: "trk_1" },
        tracking_code: "940000000000000000",
      });
    });
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: fetch as typeof globalThis.fetch,
    });

    await provider.purchaseUspsLabel({
      ...sampleRequest,
      deliveryConfirmation: "signature",
      insuranceAmount: "500.00",
    });
  });

  it("requests signature confirmation in create options", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/shipments")) {
        const body = JSON.parse(String(init?.body));
        expect(body.shipment.options).toEqual({ label_format: "PDF", delivery_confirmation: "SIGNATURE" });
        return Response.json({
          id: "shp_provider_1",
          mode: "test",
          rates: [{ id: "rate_1", carrier: "USPS", service: "GroundAdvantage", rate: "4.99", currency: "USD" }],
        });
      }
      expect(JSON.parse(String(init?.body))).toEqual({ rate: { id: "rate_1" } });
      return Response.json({
        id: "shp_provider_1",
        mode: "test",
        selected_rate: {
          id: "rate_1",
          carrier: "USPS",
          service: "GroundAdvantage",
          rate: "4.99",
          currency: "USD",
        },
        postage_label: { id: "pl_1", label_pdf_url: "https://labels.easypost.test/pl_1.pdf" },
        tracking_code: "940000000000000000",
      });
    });
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: fetch as typeof globalThis.fetch,
    });

    await provider.purchaseUspsLabel({ ...sampleRequest, deliveryConfirmation: "signature" });
  });

  it("purchaseUspsLabel validates provider insurance before mapping", async () => {
    const responseFor = (insurance: unknown) => ({
      id: "shp_provider_1",
      mode: "test",
      selected_rate: { id: "rate_1", carrier: "USPS", service: "GroundAdvantage", rate: "4.99", currency: "USD" },
      postage_label: { id: "pl_1", label_pdf_url: "https://labels.easypost.test/pl_1.pdf" },
      tracking_code: "940000000000000000",
      ...(insurance === undefined ? {} : { insurance }),
    });
    for (const insurance of ["600.00", "600.00000"]) {
      const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/shipments"))
          return Response.json({
            id: "shp_provider_1",
            mode: "test",
            rates: [{ id: "rate_1", carrier: "USPS", service: "GroundAdvantage", rate: "4.99", currency: "USD" }],
          });
        expect(JSON.parse(String(init?.body))).toEqual({ rate: { id: "rate_1" }, insurance: "600.00" });
        return Response.json(responseFor(insurance));
      });
      await createEasyPostPostageLabelProvider({
        apiKey: "EZTK_test",
        fetch: fetch as typeof globalThis.fetch,
      }).purchaseUspsLabel({
        ...sampleRequest,
        insuranceAmount: "600.00",
      });
    }
    for (const insurance of [undefined, null, 600, "600.01"]) {
      const fetch = vi.fn(async (input: RequestInfo | URL) =>
        String(input).endsWith("/shipments")
          ? Response.json({
              id: "shp_provider_1",
              mode: "test",
              rates: [{ id: "rate_1", carrier: "USPS", service: "GroundAdvantage", rate: "4.99", currency: "USD" }],
            })
          : Response.json(responseFor(insurance)),
      );
      await expect(
        createEasyPostPostageLabelProvider({
          apiKey: "EZTK_test",
          fetch: fetch as typeof globalThis.fetch,
        }).purchaseUspsLabel({
          ...sampleRequest,
          insuranceAmount: "600.00",
        }),
      ).rejects.toMatchObject({
        name: "postage_provider_capability_failure",
        capability: "insurance",
        // The label it bought, so that it can be given back.
        boughtLabel: {
          providerShipmentId: "shp_provider_1",
          providerLabelId: "pl_1",
          trackingIdentifier: "940000000000000000",
        },
      });
    }
    const uninsuredFetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/shipments")
        ? Response.json({
            id: "shp_provider_1",
            mode: "test",
            rates: [{ id: "rate_1", carrier: "USPS", service: "GroundAdvantage", rate: "4.99", currency: "USD" }],
          })
        : Response.json(responseFor(null)),
    );
    await expect(
      createEasyPostPostageLabelProvider({
        apiKey: "EZTK_test",
        fetch: uninsuredFetch as typeof globalThis.fetch,
      }).purchaseUspsLabel(sampleRequest),
    ).resolves.toBeDefined();
    const absentInsuranceFetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/shipments")
        ? Response.json({
            id: "shp_provider_1",
            mode: "test",
            rates: [{ id: "rate_1", carrier: "USPS", service: "GroundAdvantage", rate: "4.99", currency: "USD" }],
          })
        : Response.json(responseFor(undefined)),
    );
    await expect(
      createEasyPostPostageLabelProvider({
        apiKey: "EZTK_test",
        fetch: absentInsuranceFetch as typeof globalThis.fetch,
      }).purchaseUspsLabel(sampleRequest),
    ).resolves.toBeDefined();
  });

  it("passes Letter Mail package and label-size intent to EasyPost", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/shipments")) {
        const body = JSON.parse(String(init?.body));
        expect(body.shipment.parcel).toMatchObject({
          predefined_package: "Letter",
          length: 9.5,
          width: 4.125,
          height: 0.25,
          weight: 0.47,
        });
        expect(body.shipment.options).toMatchObject({
          label_format: "PDF",
          label_size: "7x3",
        });
        return Response.json({
          id: "shp_provider_letter_1",
          mode: "test",
          rates: [
            {
              id: "rate_letter_1",
              carrier: "USPS",
              service: "First",
              rate: "0.73",
              currency: "USD",
            },
          ],
        });
      }

      return Response.json({
        id: "shp_provider_letter_1",
        mode: "test",
        selected_rate: {
          id: "rate_letter_1",
          carrier: "USPS",
          service: "First",
          rate: "0.73",
          currency: "USD",
        },
        postage_label: {
          id: "pl_letter_1",
          label_pdf_url: "https://labels.easypost.test/pl_letter_1.pdf",
        },
        tracking_code: "940000000000000001",
      });
    });
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: fetch as typeof globalThis.fetch,
    });

    const label = await provider.purchaseUspsLabel({
      ...sampleRequest,
      serviceLevel: "First",
      labelSize: "7x3",
      package: {
        mailpieceClass: "letter",
        lengthInches: 9.5,
        widthInches: 4.125,
        heightInches: 0.25,
        weightOunces: 0.47,
      },
    });

    expect(label).toMatchObject({
      serviceLevel: "First",
      postageAmountCents: 73,
      providerLabelId: "pl_letter_1",
    });
  });

  it("voids labels through EasyPost refund requests", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.easypost.com/v2/shipments/shp_provider_1/refund");
      expect(init?.method).toBe("POST");

      return Response.json({
        id: "shp_provider_1",
        mode: "test",
        refund_status: "submitted",
      });
    });
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: fetch as typeof globalThis.fetch,
    });

    const voided = await provider.voidLabel({
      providerShipmentId: "shp_provider_1",
      providerLabelId: "pl_1",
      trackingIdentifier: "940000000000000000",
    });

    expect(voided).toMatchObject({
      providerName: "easypost",
      providerMode: "test",
      refundReference: "shp_provider_1",
      refundStatus: "submitted",
    });
  });

  describe("a void", () => {
    /** Answers the request for the refund as given, and a read of the shipment with how it stands. */
    function voiding(answer: () => Response, standing: () => Response = () => Response.json({ id: "shp_1" })) {
      const calls: string[] = [];
      const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push(`${method} ${new URL(String(input)).pathname}`);
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return method === "POST" ? answer() : standing();
      });
      const provider = createEasyPostPostageLabelProvider({ apiKey: "EZTK", fetch: fetch as never });
      const ask = () =>
        provider.voidLabel({ providerShipmentId: "shp_1", providerLabelId: "pl_1", trackingIdentifier: "9400" });
      const look = () => provider.readUspsShipmentRefund!({ providerShipmentId: "shp_1" });
      return { calls, ask, look };
    }
    const read = "GET /v2/shipments/shp_1";
    const post = "POST /v2/shipments/shp_1/refund";
    const refused = (status: number, code = "SHIPMENT.REFUND.UNAVAILABLE") =>
      Response.json({ error: { code, message: "No refund for 1 Example Street" } }, { status });

    it.each([
      ["refunded", { status: "refunded", refundReference: "shp_1" }],
      ["submitted", { status: "submitted", refundReference: "shp_1" }],
      ["not_applicable", { status: "rejected", refundReference: "shp_1" }],
      [null, null],
    ])("whose refund is %s is only read when somebody looks", async (refund_status, refund) => {
      const { calls, look } = voiding(
        () => refused(500),
        () => Response.json({ id: "shp_1", refund_status }),
      );
      await expect(look()).resolves.toEqual(refund);
      expect(calls).toEqual([read]);
    });

    it("is refused when EasyPost turns it down and no refund stands", async () => {
      const { calls, ask } = voiding(() => refused(422));
      await expect(ask()).resolves.toMatchObject({ refundStatus: "rejected", refundReference: null });
      expect(calls).toEqual([post, read]);
    });

    it("keeps the refund that stands when EasyPost turns down a second request", async () => {
      const { ask } = voiding(
        () => refused(422),
        () => Response.json({ id: "shp_1", refund_status: "submitted" }),
      );
      await expect(ask()).resolves.toMatchObject({ refundStatus: "submitted", refundReference: "shp_1" });
    });

    it("is refused when the label cannot be refunded at all", async () => {
      const { calls, ask } = voiding(() => Response.json({ id: "shp_1", refund_status: "not_applicable" }));
      await expect(ask()).resolves.toMatchObject({ refundStatus: "rejected", refundReference: "shp_1" });
      expect(calls).toEqual([post]);
    });

    it.each([401, 404, 429, 503])("is not known after a %i, and says which answer that was", async (status) => {
      await expect(voiding(() => refused(status, "SOME.CODE")).ask()).rejects.toMatchObject({
        name: "postage_provider_error",
        message: `EasyPost did not say how the refund stands (status ${status}).`,
        httpStatus: status,
        providerCode: "SOME.CODE",
      });
    });

    it("is not known when the refusal cannot be checked", async () => {
      const { ask } = voiding(
        () => refused(422),
        () => refused(503, "TRY.LATER"),
      );
      await expect(ask()).rejects.toMatchObject({
        message: "EasyPost did not say how the refund stands (status 503).",
        httpStatus: 503,
        providerCode: "TRY.LATER",
      });
    });

    const unreadable: [string, () => Response][] = [
      ["cannot be read", () => new Response('{"id":"shp_1","refund_st', { status: 200 })],
      ["is about another shipment", () => Response.json({ id: "shp_2" })],
      ["uses an unknown word", () => Response.json({ id: "shp_1", refund_status: "somewhere" })],
      ["has no word for a status", () => Response.json({ id: "shp_1", refund_status: false })],
    ];
    it.each(unreadable)("is not known when the accepted answer %s", async (_name, answer) => {
      await expect(voiding(answer).ask()).rejects.toMatchObject({ name: "postage_provider_error", httpStatus: 200 });
    });

    it.each(unreadable)("is not refused when the check after a refusal %s", async (_name, standing) => {
      const { calls, ask } = voiding(() => refused(422), standing);
      await expect(ask()).rejects.toMatchObject({ name: "postage_provider_error", httpStatus: 200 });
      expect(calls).toEqual([post, read]);
    });

    it.each(unreadable)("is not asked for by the job when its first look %s", async (_name, standing) => {
      const calls: (string | undefined)[] = [];
      const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls.push(init?.method);
        return standing();
      });
      const provider = createEasyPostPostageLabelProvider({ apiKey: "EZTK", fetch: fetch as never });
      await expect(provider.refundUspsShipment!({ providerShipmentId: "shp_1" })).rejects.toMatchObject({
        name: "postage_provider_error",
      });
      expect(calls).toEqual(["GET"]);
    });
  });

  it("recovers an already-purchased shipment by the operation reference", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(
        "https://api.easypost.com/v2/shipments/shipment%3Ashp_1%3Apurchase-usps-label%3Ainitial",
      );
      expect(init?.method).toBe("GET");

      return Response.json({
        id: "shp_provider_1",
        mode: "test",
        reference: "shipment:shp_1:purchase-usps-label:initial",
        selected_rate: {
          id: "rate_1",
          carrier: "USPS",
          service: "GroundAdvantage",
          rate: "4.99",
          currency: "USD",
        },
        postage_label: {
          id: "pl_1",
          label_pdf_url: "https://labels.easypost.test/pl_1.pdf",
        },
        tracking_code: "940000000000000000",
        insurance: "500.00",
      });
    });
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: fetch as typeof globalThis.fetch,
    });

    const label = await provider.recoverPurchasedUspsLabel?.({
      idempotencyKey: "shipment:shp_1:purchase-usps-label:initial",
      insuranceAmount: "500.00",
    });

    expect(label).toMatchObject({
      providerShipmentId: "shp_provider_1",
      providerLabelId: "pl_1",
      trackingIdentifier: "940000000000000000",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("recoverPurchasedUspsLabel validates provider insurance", async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        id: "shp_provider_1",
        mode: "test",
        selected_rate: {
          id: "rate_1",
          carrier: "USPS",
          service: "GroundAdvantage",
          rate: "4.99",
          currency: "USD",
        },
        postage_label: { id: "pl_1", label_pdf_url: "https://labels.easypost.test/pl_1.pdf" },
        tracking_code: "940000000000000000",
        insurance: "600.01",
      }),
    );
    await expect(
      createEasyPostPostageLabelProvider({
        apiKey: "EZTK_test",
        fetch: fetch as typeof globalThis.fetch,
      }).recoverPurchasedUspsLabel?.({
        idempotencyKey: "shipment:shp_1:purchase-usps-label:initial",
        insuranceAmount: "600.00",
      }),
    ).rejects.toMatchObject({
      name: "postage_provider_capability_failure",
      capability: "insurance",
      // The label it bought, so that it can be given back.
      boughtLabel: {
        providerShipmentId: "shp_provider_1",
        providerLabelId: "pl_1",
        trackingIdentifier: "940000000000000000",
      },
    });
  });

  it("surfaces EasyPost error messages from failed provider calls", async () => {
    const fetch = vi.fn(async () =>
      Response.json(
        {
          error: {
            message: "Invalid address.",
          },
        },
        { status: 422 },
      ),
    );
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: fetch as typeof globalThis.fetch,
    });

    await expect(provider.purchaseUspsLabel(sampleRequest)).rejects.toMatchObject({
      message: "Invalid address.",
      kind: "provider",
      nothingBought: true,
    });
  });

  it("says nothing was bought only when it failed before the buy", async () => {
    const failing = (buys: boolean) =>
      createEasyPostPostageLabelProvider({
        apiKey: "EZTK_test",
        fetch: (async (input: RequestInfo | URL) => {
          if (!buys || String(input).endsWith("/buy")) throw new TypeError("fetch failed");
          return Response.json({
            id: "shp_provider_1",
            mode: "test",
            rates: [{ id: "rate_1", carrier: "USPS", service: "GroundAdvantage", rate: "4.99", currency: "USD" }],
          });
        }) as typeof globalThis.fetch,
      });
    await expect(failing(false).purchaseUspsLabel(sampleRequest)).rejects.toMatchObject({
      message: "EasyPost did not answer. Nothing was bought.",
      nothingBought: true,
    });
    await expect(
      failing(true).purchaseUspsLabel({ ...sampleRequest, sender: { ...sampleRequest.sender, city: " " } }),
    ).rejects.toMatchObject({ message: "City is required.", nothingBought: true });
    await expect(failing(true).purchaseUspsLabel(sampleRequest)).rejects.not.toHaveProperty("nothingBought", true);
  });

  it.each([
    ["test", "production"],
    ["production", "test"],
  ] as const)("buys nothing with a key of the other mode where the mode is %s", async (mode, answered) => {
    const paths: string[] = [];
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZ_other",
      mode,
      fetch: (async (input: RequestInfo | URL) => {
        paths.push(new URL(String(input)).pathname);
        return Response.json({
          id: "shp_provider_1",
          mode: answered,
          rates: [{ id: "rate_1", carrier: "USPS", service: "GroundAdvantage", rate: "4.99", currency: "USD" }],
        });
      }) as typeof globalThis.fetch,
    });
    await expect(provider.purchaseUspsLabel(sampleRequest)).rejects.toMatchObject({
      name: "postage_provider_validation_failed",
      message: "The shipment is not in this postage account's mode.",
      nothingBought: true,
    });
    expect(paths).toEqual(["/v2/shipments"]);
  });

  it.each([undefined, null, "", "sandbox"])("buys a label where EasyPost names its mode as %s", async (answered) => {
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZ_unnamed",
      mode: "production",
      fetch: (async (input: RequestInfo | URL) =>
        Response.json({
          id: "shp_provider_1",
          ...(answered === undefined ? {} : { mode: answered }),
          rates: [{ id: "rate_1", carrier: "USPS", service: "GroundAdvantage", rate: "4.99", currency: "USD" }],
          ...(String(input).endsWith("/buy")
            ? {
                mode: "production",
                tracking_code: "9400",
                postage_label: { id: "pl_1", label_pdf_url: "https://labels.example.test/1.pdf" },
              }
            : {}),
        })) as typeof globalThis.fetch,
    });
    await expect(provider.purchaseUspsLabel(sampleRequest)).resolves.toMatchObject({
      providerMode: "production",
      providerLabelId: "pl_1",
    });
  });

  it.each([
    [402, "PAYMENT_REQUIRED", true],
    [401, "UNAUTHORIZED", true],
    [404, "NOT_FOUND", true],
    [422, "SHIPMENT.MISSING_RATE", true],
    [422, "SHIPMENT.RATE.CARRIER_ACCOUNT_INVALID", true],
    // The carrier may have made a label, or still be making it.
    [422, "SHIPMENT.PURCHASE.FAILURE", false],
    [422, "SHIPMENT.POSTAGE.FAILURE", false],
    [422, "SHIPMENT.POSTAGE.NO_RESPONSE", false],
    [422, "SHIPMENT.POSTAGE.TIMED_OUT", false],
    [422, "SHIPMENT.POSTAGE.EXISTS", false],
    [422, "SHIPMENT.PURCHASE.IN_PROGRESS", false],
    [500, "PAYMENT_REQUIRED", false],
    // Something other than EasyPost's API may have answered.
    [402, null, false],
    [404, null, false],
  ])("reads a %s answer to a return label's buy with code %s as nothing bought: %s", async (status, code, nothing) => {
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: (async (input: RequestInfo | URL) =>
        String(input).endsWith("/buy")
          ? Response.json({ error: { ...(code ? { code } : {}), message: "The carrier's reason." } }, { status })
          : Response.json({
              id: "shp_provider_1",
              mode: "test",
              rates: [{ id: "rate_1", carrier: "USPS", service: "GroundAdvantage", rate: "4.99", currency: "USD" }],
            })) as typeof globalThis.fetch,
    });
    const returned = { ...sampleRequest, subjectKind: "return-shipment" } as const;
    const refusal = {
      kind: "provider",
      message: "The carrier's reason.",
      providerCode: code,
      httpStatus: status,
    };
    await expect(provider.purchaseUspsLabel(returned)).rejects.toMatchObject({ ...refusal, nothingBought: nothing });
    // An order's label, and one with insurance, still wait for a lookup to say so.
    await expect(provider.purchaseUspsLabel(sampleRequest)).rejects.toMatchObject({ ...refusal, nothingBought: false });
    await expect(provider.purchaseUspsLabel({ ...returned, insuranceAmount: "50.00" })).rejects.toMatchObject({
      nothingBought: false,
    });
  });

  it("does not take text in the code's place for a code", async () => {
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: (async () =>
        Response.json({ error: { code: "417 Montgomery Street" } }, { status: 422 })) as typeof globalThis.fetch,
    });
    await expect(provider.recoverPurchasedUspsLabel!({ idempotencyKey: "cs_ful_1" })).rejects.toMatchObject({
      providerCode: null,
      httpStatus: 422,
    });
  });

  it("never waits for a purchase or its lookup without an end", async () => {
    const waits: [string, boolean][] = [];
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input).split("/").at(-1)!;
        waits.push([path, init?.signal instanceof AbortSignal]);
        if (path === "cs_ful_1") return new Response("{}", { status: 404 });
        return Response.json({
          shipments: [],
          id: "shp_provider_1",
          mode: "test",
          rates: [{ id: "rate_1", carrier: "USPS", service: "GroundAdvantage", rate: "4.99", currency: "USD" }],
          postage_label: { id: "pl_1", label_pdf_url: "https://l.test/1.pdf" },
          tracking_code: "9400",
        });
      }) as typeof globalThis.fetch,
    });
    await provider.purchaseUspsLabel(sampleRequest);
    await provider.recoverPurchasedUspsLabel!({ idempotencyKey: "cs_ful_1" });
    // Nothing else claims a return label's purchase meanwhile, so it is never cut short.
    await provider.purchaseUspsLabel({ ...sampleRequest, subjectKind: "return-shipment" });
    expect(waits).toEqual([
      ["shipments", true],
      ["buy", true],
      ["cs_ful_1", true],
      ["shipments?page_size=100", true],
      ["shipments", true],
      ["buy", false],
    ]);
  });

  it("finds no label only when the account can be read", async () => {
    const recover = (list: Response, shipment = new Response("{}", { status: 404 })) =>
      createEasyPostPostageLabelProvider({
        apiKey: "EZTK_test",
        fetch: (async (input: RequestInfo | URL) =>
          String(input).endsWith("/shipments?page_size=100") ? list : shipment) as typeof globalThis.fetch,
      }).recoverPurchasedUspsLabel!({ idempotencyKey: "cs_ful_1" });
    await expect(recover(Response.json({ shipments: [] }))).resolves.toBeNull();
    await expect(recover(new Response("{}", { status: 404 }))).rejects.toThrow("EasyPost request failed.");
    await expect(recover(Response.json({}))).rejects.toThrow();
    const label = { id: "pl_1", label_pdf_url: "https://l.test/1.pdf" };
    const listed = { id: "shp_1", mode: "test", reference: "cs_ful_1", postage_label: label, tracking_code: "9400" };
    const others = { ...listed, id: "shp_2", reference: "cs_ful_2" };
    await expect(recover(Response.json({ shipments: [others] }))).resolves.toBeNull();
    await expect(recover(Response.json({ shipments: [others, listed] }))).resolves.toMatchObject({
      providerShipmentId: "shp_1",
    });
    const unread = new Response("{}", { status: 500 });
    await expect(
      recover(unread, Response.json({ id: "shp_1", mode: "test", postage_label: null })),
    ).resolves.toBeNull();
    // An answer that is cut off or is no shipment says nothing about the label.
    for (const unreadable of [new Response('{"id":"shp_1","postage_'), Response.json(null), Response.json({})]) {
      await expect(recover(unread, unreadable)).rejects.toThrow("could not be read");
    }
    // Bought, though its tracking number is not back yet.
    const bought = { id: "shp_1", mode: "test", postage_label: label };
    await expect(recover(unread, Response.json(bought))).rejects.toMatchObject({ capability: "tracking" });
  });

  it("fails closed when EasyPost cannot provide the requested USPS service level", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/shipments")) {
        return Response.json({
          id: "shp_provider_1",
          mode: "test",
          rates: [
            {
              id: "rate_1",
              carrier: "USPS",
              service: "MediaMail",
              rate: "4.99",
              currency: "USD",
            },
          ],
        });
      }

      throw new Error("Buy should not be called when the requested service is unavailable.");
    });
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: fetch as typeof globalThis.fetch,
    });

    await expect(provider.purchaseUspsLabel(sampleRequest)).rejects.toMatchObject({
      name: "postage_provider_capability_failure",
      kind: "capability",
      capability: "usps-service-level",
      providerName: "easypost",
      providerMode: "test",
    } satisfies Partial<PostageLabelProviderError>);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("quotes a USPS rate from an unbought shipment without a reference or a buy", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toMatch(/\/shipments$/);
      expect(JSON.parse(String(init?.body)).shipment).not.toHaveProperty("reference");
      return Response.json({
        id: "shp_quote_1",
        mode: "test",
        rates: [
          { id: "rate_g", carrier: "USPS", service: "GroundAdvantage", rate: "4.71", currency: "USD" },
          { id: "rate_p", carrier: "USPS", service: "Priority", rate: "9.85", currency: "USD" },
        ],
      });
    });
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: fetch as typeof globalThis.fetch,
    });
    const { idempotencyKey: _unused, ...request } = sampleRequest;

    await expect(provider.quoteUspsLabel!(request)).resolves.toEqual({
      providerName: "easypost",
      providerMode: "test",
      carrierName: "USPS",
      serviceLevel: "GroundAdvantage",
      postageAmountCents: 471,
      postageCurrency: "USD",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["USPS_GROUND_ADVANTAGE", "GroundAdvantage"],
    ["usps_ground_advantage", "GroundAdvantage"],
    ["GroundAdvantage", "GroundAdvantage"],
    ["PRIORITY", "Priority"],
    ["usps_priority", "Priority"],
    ["PRIORITY_EXPRESS", "Express"],
    ["MEDIA_MAIL", "MediaMail"],
    ["First", "First"],
    ["usps_first_class_mail", "First"],
  ])("asks for %s by EasyPost's name %s", async (serviceLevel, service) => {
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: (async () =>
        Response.json({
          id: "shp_quote_3",
          mode: "test",
          rates: ["First", "Priority", "Express", "GroundAdvantage", "MediaMail", "LibraryMail"].map((name) => ({
            id: `rate_${name}`,
            carrier: "USPS",
            service: name,
            rate: "4.71",
            currency: "USD",
          })),
        })) as typeof globalThis.fetch,
    });
    await expect(provider.quoteUspsLabel!({ ...sampleRequest, serviceLevel })).resolves.toMatchObject({
      serviceLevel: service,
    });
  });

  it("never quotes with a live key, and refuses a quote whose shipment is not in test mode", async () => {
    const { idempotencyKey: _unused, ...request } = sampleRequest;
    const shipment = (mode?: string) =>
      Response.json({
        id: "shp_quote_2",
        ...(mode ? { mode } : {}),
        rates: [{ id: "rate_g", carrier: "USPS", service: "GroundAdvantage", rate: "4.71", currency: "USD" }],
      });
    const live = vi.fn(async () => shipment("production"));
    const production = createEasyPostPostageLabelProvider({
      apiKey: "EZAK",
      mode: "production",
      fetch: live as typeof globalThis.fetch,
    });
    await expect(production.quoteUspsLabel!(request)).rejects.toMatchObject({ name: "postage_live_mode_refused" });
    expect(live).not.toHaveBeenCalled();
    for (const mode of ["production", undefined]) {
      const sandbox = createEasyPostPostageLabelProvider({
        apiKey: "EZTK_test",
        fetch: (async () => shipment(mode)) as typeof globalThis.fetch,
      });
      await expect(sandbox.quoteUspsLabel!(request)).rejects.toMatchObject({ name: "postage_live_mode_refused" });
    }
  });

  it("quotes with a live key where live labels are turned on, and refuses a shipment in another mode", async () => {
    const { idempotencyKey: _unused, ...request } = sampleRequest;
    const quote = (mode?: string) =>
      createEasyPostPostageLabelProvider({
        apiKey: "EZAK",
        mode: "production",
        liveShipments: true,
        fetch: (async () =>
          Response.json({
            id: "shp_quote_4",
            ...(mode ? { mode } : {}),
            rates: [{ id: "rate_g", carrier: "USPS", service: "GroundAdvantage", rate: "4.71", currency: "USD" }],
          })) as typeof globalThis.fetch,
      }).quoteUspsLabel!(request);

    await expect(quote("production")).resolves.toMatchObject({ providerMode: "production", postageAmountCents: 471 });
    await expect(quote("test")).rejects.toMatchObject({ name: "postage_live_mode_refused" });
    await expect(quote()).rejects.toMatchObject({ name: "postage_live_mode_refused" });
  });

  it.each([
    [null, 471],
    ["50.00", 571],
    ["100.00", 571],
    ["600.00", 1071],
    ["600.50", 1072],
  ])("quotes a label insured for %s at %s cents, with what the insurance costs", async (insuranceAmount, cents) => {
    const provider = createEasyPostPostageLabelProvider({
      apiKey: "EZTK_test",
      fetch: (async () =>
        Response.json({
          id: "shp_quote_5",
          mode: "test",
          rates: [{ id: "rate_g", carrier: "USPS", service: "GroundAdvantage", rate: "4.71", currency: "USD" }],
        })) as typeof globalThis.fetch,
    });
    await expect(provider.quoteUspsLabel!({ ...sampleRequest, insuranceAmount })).resolves.toMatchObject({
      postageAmountCents: cents,
    });
  });

  describe("shipments bought by id", () => {
    type Shipment = {
      id: string;
      mode?: string;
      rates: unknown[];
      postage_label?: unknown;
      tracking_code?: string;
      tracker?: { public_url?: string };
    };
    /** EasyPost as documented: a shipment is bought at most once, and buying it again is refused. */
    function easyPost(rate: { rate: string; currency: string }, mode: string | undefined = "test") {
      const shipments = new Map<string, Shipment>();
      const calls: string[] = [];
      let charges = 0;
      let tracking = true;
      let insures = true;
      const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        calls.push(`${method} ${url.pathname}`);
        if (method === "POST" && url.pathname.endsWith("/shipments")) {
          const id = `shp_${shipments.size + 1}`;
          const shipment: Shipment = {
            id,
            ...(mode ? { mode } : {}),
            rates: [{ id: "rate_1", carrier: "USPS", service: "GroundAdvantage", ...rate }],
          };
          shipments.set(id, shipment);
          return Response.json(shipment);
        }
        const id = decodeURIComponent(url.pathname.split("/")[3] ?? "");
        const shipment = shipments.get(id);
        if (!shipment) return Response.json({ error: { code: "NOT_FOUND", message: "Not found" } }, { status: 404 });
        if (method === "GET") return Response.json(shipment);
        if (shipment.postage_label)
          return Response.json(
            { error: { code: "SHIPMENT.POSTAGE.EXISTS", message: "Postage has already been purchased" } },
            { status: 422 },
          );
        charges++;
        const { insurance } = JSON.parse(String(init?.body)) as { insurance?: string };
        if (insurance && insures) Object.assign(shipment, { insurance });
        shipment.postage_label = { id: `pl_${id}`, label_pdf_url: `https://labels.easypost.test/${id}.pdf` };
        if (tracking) shipment.tracking_code = "9400100000000000000000";
        if (tracking) shipment.tracker = { public_url: `https://track.easypost.com/track/v1/${id}` };
        Object.assign(shipment, { selected_rate: shipment.rates[0] });
        return Response.json(shipment);
      });
      return {
        fetch: fetch as typeof globalThis.fetch,
        shipments,
        calls,
        charges: () => charges,
        loseTracking: () => void (tracking = false),
        loseInsurance: () => void (insures = false),
      };
    }
    const create = sampleRequest;
    const usd = (amountCents: number) => ({ amountCents, currency: "USD" });
    const buys = (calls: readonly string[]) => calls.filter((call) => call.endsWith("/buy")).length;

    it("refuses a live key before any request, and creates a test shipment without buying it", async () => {
      const live = easyPost({ rate: "1.00", currency: "USD" }, "production");
      const production = createEasyPostPostageLabelProvider({ apiKey: "EZAK", mode: "production", fetch: live.fetch });
      await expect(production.createUspsShipment!(create)).rejects.toMatchObject({ name: "postage_live_mode_refused" });
      expect(live.calls).toEqual([]);

      const sandbox = easyPost({ rate: "1.00", currency: "USD" });
      const provider = createEasyPostPostageLabelProvider({ apiKey: "EZTK", fetch: sandbox.fetch });
      await expect(provider.createUspsShipment!(create)).resolves.toEqual({
        providerName: "easypost",
        providerMode: "test",
        providerShipmentId: "shp_1",
      });
      expect(sandbox.calls).toEqual(["POST /v2/shipments"]);
    });

    it("buys a live shipment once where live labels are turned on, and only reads it where they are not", async () => {
      const account = easyPost({ rate: "1.00", currency: "USD" }, "production");
      const live = { apiKey: "EZAK", mode: "production" as const, fetch: account.fetch };
      const on = createEasyPostPostageLabelProvider({ ...live, liveShipments: true });
      const off = createEasyPostPostageLabelProvider(live);
      const created = await on.createUspsShipment!(create);
      expect(created).toMatchObject({ providerMode: "production" });
      const buy = {
        providerShipmentId: created.providerShipmentId,
        serviceLevel: "USPS_GROUND_ADVANTAGE",
        maxPostage: usd(100),
      };
      await expect(off.buyUspsShipment!(buy)).rejects.toMatchObject({ name: "postage_live_mode_refused" });
      expect(account.charges()).toBe(0);

      const label = await on.buyUspsShipment!(buy);
      expect(label).toMatchObject({ providerMode: "production", postageAmountCents: 100 });
      // Turning live labels off again never hides one that was already paid for.
      await expect(off.buyUspsShipment!(buy)).resolves.toMatchObject({ providerLabelId: label.providerLabelId });
      expect(account.charges()).toBe(1);
    });

    it("never buys a test shipment with a live key", async () => {
      const account = easyPost({ rate: "1.00", currency: "USD" }, "test");
      const provider = createEasyPostPostageLabelProvider({
        apiKey: "EZAK",
        mode: "production",
        liveShipments: true,
        fetch: account.fetch,
      });
      await expect(provider.createUspsShipment!(create)).rejects.toMatchObject({ name: "postage_live_mode_refused" });
      await expect(
        provider.buyUspsShipment!({
          providerShipmentId: "shp_1",
          serviceLevel: "USPS_GROUND_ADVANTAGE",
          maxPostage: usd(100),
        }),
      ).rejects.toMatchObject({ name: "postage_live_mode_refused" });
      expect(buys(account.calls)).toBe(0);
    });

    it("counts the insurance against the reviewed price, and in what the label cost", async () => {
      const account = easyPost({ rate: "4.71", currency: "USD" });
      const provider = createEasyPostPostageLabelProvider({ apiKey: "EZTK", fetch: account.fetch });
      const { providerShipmentId } = await provider.createUspsShipment!({ ...create, insuranceAmount: "600.00" });
      const buy = { providerShipmentId, serviceLevel: "USPS_GROUND_ADVANTAGE", insuranceAmount: "600.00" };
      await expect(provider.buyUspsShipment!({ ...buy, maxPostage: usd(1070) })).rejects.toMatchObject({
        name: "postage_rate_changed",
        currentAmountCents: 1071,
      });
      expect(buys(account.calls)).toBe(0);
      await expect(provider.buyUspsShipment!({ ...buy, maxPostage: usd(1071) })).resolves.toMatchObject({
        postageAmountCents: 1071,
      });
      // Read again later, for example after a lost answer, it costs the same.
      await expect(provider.retrieveUspsShipment!({ providerShipmentId })).resolves.toMatchObject({
        postageAmountCents: 1071,
      });
    });

    it("names a label sold without the insurance asked for, however its caller comes by it", async () => {
      const account = easyPost({ rate: "4.71", currency: "USD" });
      account.loseInsurance();
      const provider = createEasyPostPostageLabelProvider({ apiKey: "EZTK", fetch: account.fetch });
      const insured = { serviceLevel: "USPS_GROUND_ADVANTAGE", insuranceAmount: "600.00", maxPostage: usd(1071) };
      const { providerShipmentId } = await provider.createUspsShipment!(create);
      const uninsured = (id: string) => ({
        capability: "insurance",
        nothingBought: false,
        boughtLabel: {
          providerShipmentId: id,
          providerLabelId: `pl_${id}`,
          trackingIdentifier: "9400100000000000000000",
        },
      });
      const buy = { ...insured, providerShipmentId };
      await expect(provider.buyUspsShipment!(buy)).rejects.toMatchObject(uninsured(providerShipmentId));
      // Asked for again, it is the same label and still not insured.
      await expect(provider.buyUspsShipment!(buy)).rejects.toMatchObject(uninsured(providerShipmentId));
      expect(buys(account.calls)).toBe(1);
      // Two buys racing past that read: the one EasyPost refuses reads the label the other bought.
      account.shipments.set("shp_race", {
        id: "shp_race",
        mode: "test",
        rates: account.shipments.get(providerShipmentId)!.rates,
      });
      const race = { ...insured, providerShipmentId: "shp_race" };
      const raced = await Promise.allSettled([provider.buyUspsShipment!(race), provider.buyUspsShipment!(race)]);
      expect(raced).toMatchObject([1, 2].map(() => ({ status: "rejected", reason: uninsured("shp_race") })));
      expect(account.charges()).toBe(2);

      // Reading it says so beside how a refund stands, and only to a caller that names an insured value.
      Object.assign(account.shipments.get(providerShipmentId)!, { refund_status: "submitted" });
      await expect(
        provider.retrieveUspsShipment!({ providerShipmentId, insuranceAmount: "600.00" }),
      ).resolves.toMatchObject({ providerShipmentId, refund: "submitted", lacksInsurance: true });
      expect(await provider.retrieveUspsShipment!({ providerShipmentId })).not.toHaveProperty("lacksInsurance");
    });

    it.each([
      ["600.00", "600", true],
      ["600.00", "600.0", true],
      ["600", "600.00", true],
      ["600.0", "600.00000", true],
      // Whole cents: as floating point these two are the same number.
      ["90071992547409.91", "90071992547409.92", false],
      ["600.00", "599.99", false],
      ["600.00", "600.001", false],
      ["600.00", "0.00", false],
      ["600.00", "", false],
      ["600.00", null, false],
      ["0", null, true],
      ["0.00", null, true],
      ["", null, true],
      [null, null, true],
    ])("reads a label asked to be insured for %s and insured for %s", async (asked, insured, asAsked) => {
      const account = easyPost({ rate: "4.71", currency: "USD" });
      const provider = createEasyPostPostageLabelProvider({ apiKey: "EZTK", fetch: account.fetch });
      const { providerShipmentId } = await provider.createUspsShipment!(create);
      Object.assign(account.shipments.get(providerShipmentId)!, {
        insurance: insured,
        postage_label: { id: "pl_read", label_pdf_url: "https://labels.easypost.test/read.pdf" },
      });
      const found = await provider.retrieveUspsShipment!({ providerShipmentId, insuranceAmount: asked });
      expect(found).toMatchObject({ providerShipmentId });
      expect(found!.lacksInsurance ?? false).toBe(!asAsked);
      const bought = provider.buyUspsShipment!({
        providerShipmentId,
        serviceLevel: "USPS_GROUND_ADVANTAGE",
        insuranceAmount: asked,
        maxPostage: usd(471),
      });
      if (asAsked) await expect(bought).resolves.toMatchObject({ providerLabelId: "pl_read" });
      else await expect(bought).rejects.toMatchObject({ capability: "insurance" });
    });

    it.each([["production"], [undefined]])("refuses before /buy when the shipment reports mode %s", async (mode) => {
      const sandbox = easyPost({ rate: "1.00", currency: "USD" }, mode);
      const provider = createEasyPostPostageLabelProvider({ apiKey: "EZTK", fetch: sandbox.fetch });
      sandbox.shipments.set("shp_x", { id: "shp_x", ...(mode ? { mode } : {}), rates: [] });
      await expect(
        provider.buyUspsShipment!({
          providerShipmentId: "shp_x",
          serviceLevel: "USPS_GROUND_ADVANTAGE",
          maxPostage: usd(100),
        }),
      ).rejects.toMatchObject({ name: "postage_live_mode_refused" });
      expect(buys(sandbox.calls)).toBe(0);
    });

    it.each([
      ["EUR 1.00", { rate: "1.00", currency: "EUR" }],
      ["USD 1.005", { rate: "1.005", currency: "USD" }],
      ["USD 1.01", { rate: "1.01", currency: "USD" }],
      ["USD 1e0", { rate: "1e0", currency: "USD" }],
    ])("refuses %s against a reviewed USD 1.00 before /buy", async (_name, rate) => {
      const sandbox = easyPost(rate);
      const provider = createEasyPostPostageLabelProvider({ apiKey: "EZTK", fetch: sandbox.fetch });
      const { providerShipmentId } = await provider.createUspsShipment!(create);
      await expect(
        provider.buyUspsShipment!({ providerShipmentId, serviceLevel: "USPS_GROUND_ADVANTAGE", maxPostage: usd(100) }),
      ).rejects.toMatchObject({ name: "postage_rate_changed", quotedAmountCents: 100 });
      expect(buys(sandbox.calls)).toBe(0);
      expect(sandbox.charges()).toBe(0);
    });

    it("buys a shipment once; buying it again answers with the label already bought", async () => {
      const sandbox = easyPost({ rate: "1.00", currency: "USD" });
      const provider = createEasyPostPostageLabelProvider({ apiKey: "EZTK", fetch: sandbox.fetch });
      const { providerShipmentId } = await provider.createUspsShipment!(create);
      const buy = { providerShipmentId, serviceLevel: "USPS_GROUND_ADVANTAGE", maxPostage: usd(100) };
      const first = await provider.buyUspsShipment!(buy);
      expect(first).toMatchObject({
        providerShipmentId,
        postageAmountCents: 100,
        postageCurrency: "USD",
        trackingIdentifier: "9400100000000000000000",
        publicTrackingUrl: `https://track.easypost.com/track/v1/${providerShipmentId}`,
        labelDocumentUrl: `https://labels.easypost.test/${providerShipmentId}.pdf`,
      });
      // A shipment that already has a label is answered from it without another /buy.
      await expect(provider.buyUspsShipment!(buy)).resolves.toMatchObject({ providerLabelId: first.providerLabelId });
      expect(buys(sandbox.calls)).toBe(1);
      // Two buys racing past that read meet EasyPost's refusal and still return the one label.
      sandbox.shipments.set("shp_race", {
        id: "shp_race",
        mode: "test",
        rates: sandbox.shipments.get(providerShipmentId)!.rates,
      });
      const race = { ...buy, providerShipmentId: "shp_race" };
      const raced = await Promise.all([provider.buyUspsShipment!(race), provider.buyUspsShipment!(race)]);
      expect(raced[0].providerLabelId).toBe(raced[1].providerLabelId);
      expect(sandbox.charges()).toBe(2);
    });

    it("reads a label without tracking as bought, an unbought shipment as null, and fails on a missing one", async () => {
      const sandbox = easyPost({ rate: "1.00", currency: "USD" });
      const provider = createEasyPostPostageLabelProvider({ apiKey: "EZTK", fetch: sandbox.fetch });
      const { providerShipmentId } = await provider.createUspsShipment!(create);
      await expect(provider.retrieveUspsShipment!({ providerShipmentId })).resolves.toBeNull();
      sandbox.loseTracking();
      await provider.buyUspsShipment!({
        providerShipmentId,
        serviceLevel: "USPS_GROUND_ADVANTAGE",
        maxPostage: usd(100),
      });
      await expect(provider.retrieveUspsShipment!({ providerShipmentId })).resolves.toMatchObject({
        providerShipmentId,
        trackingIdentifier: null,
        labelDocumentUrl: expect.stringContaining(providerShipmentId),
      });
      // Not found is not "not bought": the caller keeps checking.
      await expect(provider.retrieveUspsShipment!({ providerShipmentId: "shp_missing" })).rejects.toMatchObject({
        name: "postage_provider_error",
      });
    });

    it("never waits without an end to read a shipment", async () => {
      const waits: boolean[] = [];
      const provider = createEasyPostPostageLabelProvider({
        apiKey: "EZTK",
        fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
          waits.push(init?.signal instanceof AbortSignal);
          return Response.json({ id: "shp_1", mode: "test" });
        }) as typeof globalThis.fetch,
      });
      await expect(provider.retrieveUspsShipment!({ providerShipmentId: "shp_1" })).resolves.toBeNull();
      expect(waits).toEqual([true]);
    });

    it.each([
      [null, undefined],
      ["submitted", "submitted"],
      ["refunded", "refunded"],
      ["rejected", "rejected"],
      ["not_applicable", "rejected"],
    ])("reads a label whose refund status is %s as refund %s", async (status, refund) => {
      const provider = createEasyPostPostageLabelProvider({
        apiKey: "EZTK",
        fetch: (async () =>
          Response.json({
            id: "shp_1",
            mode: "test",
            postage_label: { id: "pl_1", label_pdf_url: "https://labels.easypost.test/shp_1.pdf" },
            refund_status: status,
          })) as typeof globalThis.fetch,
      });
      const found = await provider.retrieveUspsShipment!({ providerShipmentId: "shp_1" });
      expect(found).toMatchObject({ providerShipmentId: "shp_1", providerLabelId: "pl_1" });
      expect(found?.refund).toBe(refund);
      // A label no refund was asked for carries no word about one.
      if (!refund) expect(found).not.toHaveProperty("refund");
    });

    describe("refunds", () => {
      /** One shipment whose refund stands as `status` says, answering each POST as given. */
      function refunding(answers: (() => Response)[], status: { now: string | null } = { now: null }) {
        const calls: string[] = [];
        const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = init?.method ?? "GET";
          calls.push(`${method} ${new URL(String(input)).pathname}`);
          expect(init?.signal).toBeInstanceOf(AbortSignal);
          if (method === "POST") return answers.shift()!();
          return Response.json({ id: "shp_1", refund_status: status.now });
        });
        const provider = createEasyPostPostageLabelProvider({ apiKey: "EZTK", fetch: fetch as never });
        return { calls, ask: () => provider.refundUspsShipment!({ providerShipmentId: "shp_1" }) };
      }
      const read = "GET /v2/shipments/shp_1";
      const post = "POST /v2/shipments/shp_1/refund";

      it("asks once, and afterwards only reads how the refund stands", async () => {
        const status = { now: null as string | null };
        const { calls, ask } = refunding(
          [
            () => {
              status.now = "submitted";
              return Response.json({ id: "shp_1", refund_status: "submitted" });
            },
          ],
          status,
        );
        await expect(ask()).resolves.toEqual({ status: "submitted", refundReference: "shp_1" });
        await expect(ask()).resolves.toEqual({ status: "submitted", refundReference: "shp_1" });
        status.now = "refunded";
        await expect(ask()).resolves.toEqual({ status: "refunded", refundReference: "shp_1" });
        status.now = "not_applicable";
        await expect(ask()).resolves.toEqual({ status: "rejected", refundReference: "shp_1" });
        expect(calls).toEqual([read, post, read, read, read]);
      });

      it("reads the shipment again when the request is refused, since an earlier one may stand", async () => {
        const status = { now: null as string | null };
        const refused = () => Response.json({ error: { message: "Refund already requested" } }, { status: 422 });
        const standing = refunding(
          [
            () => {
              status.now = "submitted";
              return refused();
            },
          ],
          status,
        );
        await expect(standing.ask()).resolves.toEqual({ status: "submitted", refundReference: "shp_1" });
        const plain = refunding([refused]);
        await expect(plain.ask()).resolves.toEqual({ status: "rejected", refundReference: null });
        expect(plain.calls).toEqual([read, post, read]);
      });

      it.each([
        ["a server error", () => Response.json({ error: { message: "Try later" } }, { status: 503 })],
        ["an answer without a status", () => Response.json({ id: "shp_1" })],
        ["an answer that is not JSON", () => new Response("<html>", { status: 200 })],
      ])("says nothing either way after %s", async (_name, answer) => {
        await expect(refunding([answer]).ask()).rejects.toMatchObject({ name: "postage_provider_error" });
      });
    });
  });

  it("reads a label document only from EasyPost's file bucket, without the API key", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");
    const fetch = vi.fn(async () => new Response(pdf, { status: 200 }));
    const provider = createEasyPostPostageLabelProvider({ apiKey: "EZTK_secret", fetch });
    const url = "https://easypost-files.s3.us-west-2.amazonaws.com/files/postage_label/20261215/label.pdf";
    const document = await provider.readLabelDocument!({ providerShipmentId: "shp_1", labelDocumentUrl: url });
    expect(document.contentType).toBe("application/pdf");
    expect(Array.from(document.bytes)).toEqual(Array.from(pdf));
    const [called, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(called).toBe(url);
    expect(init).toMatchObject({ method: "GET", redirect: "error" });
    expect(JSON.stringify(init.headers ?? {})).not.toContain("EZTK_secret");
    for (const refused of [
      "http://easypost-files.s3.us-west-2.amazonaws.com/files/label.pdf",
      "https://easypost-files.s3.amazonaws.com.evil.example/label.pdf",
      "https://other-bucket.s3.amazonaws.com/label.pdf",
      "https://easypost-files.s3.evil.example.amazonaws.com/label.pdf",
      "https://user@easypost-files.s3.amazonaws.com/label.pdf",
      "https://easypost-files.s3.amazonaws.com:8443/label.pdf",
      "not a url",
    ]) {
      expect(easyPostLabelDocumentLocation(refused), refused).toBeNull();
      await expect(
        provider.readLabelDocument!({ providerShipmentId: "shp_1", labelDocumentUrl: refused }),
      ).rejects.toBeInstanceOf(PostageLabelProviderError);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(
      easyPostLabelDocumentLocation("https://easypost-files.s3-us-west-2.amazonaws.com/files/a.png"),
    ).not.toBeNull();
    expect(easyPostLabelDocumentLocation("https://easypost-files.s3.amazonaws.com/files/a.png")).not.toBeNull();
  });

  it("refuses a label document that is not a PDF or an image, failed, or too large", async () => {
    const url = "https://easypost-files.s3.amazonaws.com/files/postage_label/label.pdf";
    const read = (response: Response) =>
      createEasyPostPostageLabelProvider({ apiKey: "key", fetch: vi.fn(async () => response) }).readLabelDocument!({
        providerShipmentId: "shp_1",
        labelDocumentUrl: url,
      });
    await expect(read(new Response("<html>denied</html>", { status: 200 }))).rejects.toThrow(/not a PDF/);
    await expect(read(new Response("%PDF-1.4", { status: 403 }))).rejects.toThrow(/did not return/);
    await expect(
      read(new Response("%PDF-1.4", { status: 200, headers: { "content-length": String(6 * 1024 * 1024) } })),
    ).rejects.toThrow(/too large/);
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
    await expect(read(new Response(png, { status: 200 }))).resolves.toMatchObject({ contentType: "image/png" });
  });

  it("stops reading a label document past its limit when no length is sent", async () => {
    const url = "https://easypost-files.s3.amazonaws.com/files/postage_label/label.pdf";
    const chunk = 64 * 1024;
    let pulled = 0;
    // An endless body with no content-length: reading it whole would never finish.
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += chunk;
            controller.enqueue(new Uint8Array(chunk).fill(0x25));
          },
        }),
        { status: 200 },
      );
    const provider = (response: Response) =>
      createEasyPostPostageLabelProvider({ apiKey: "key", fetch: vi.fn(async () => response) });
    await expect(
      provider(endless()).readLabelDocument!({ providerShipmentId: "shp_1", labelDocumentUrl: url }),
    ).rejects.toThrow(/too large/);
    expect(pulled).toBeLessThanOrEqual(5 * 1024 * 1024 + 2 * chunk);
    // The caller's allowance is the limit when it is smaller.
    pulled = 0;
    await expect(
      provider(endless()).readLabelDocument!({ providerShipmentId: "shp_1", labelDocumentUrl: url, maxBytes: 1000 }),
    ).rejects.toThrow(/too large/);
    expect(pulled).toBeLessThanOrEqual(2 * chunk);
    const pdf = new TextEncoder().encode("%PDF-1.4\n%%EOF\n");
    await expect(
      provider(new Response(pdf, { status: 200 })).readLabelDocument!({
        providerShipmentId: "shp_1",
        labelDocumentUrl: url,
        maxBytes: pdf.byteLength - 1,
      }),
    ).rejects.toThrow(/too large/);
  });

  it("verifies EasyPost webhook HMAC signatures", () => {
    const rawBody = JSON.stringify({ id: "evt_1" });
    const timestamp = "Tue, 19 Aug 2025 20:37:09 -0000";
    const headers = signedEasyPostHeaders({
      rawBody,
      timestamp,
      path: "/api/fulfillment/provider/postage/webhooks",
      secret: "whsec_test",
    });

    expect(() =>
      verifyEasyPostWebhookSignature({
        rawBody,
        method: "POST",
        path: "/api/fulfillment/provider/postage/webhooks",
        headers,
        webhookSecret: "whsec_test",
        now: () => new Date("2025-08-19T20:37:20.000Z"),
      }),
    ).not.toThrow();
  });

  it("rejects EasyPost webhook signatures outside the tolerance window", () => {
    const rawBody = JSON.stringify({ id: "evt_1" });
    const timestamp = "Tue, 19 Aug 2025 20:37:09 -0000";
    const headers = signedEasyPostHeaders({
      rawBody,
      timestamp,
      path: "/api/fulfillment/provider/postage/webhooks",
      secret: "whsec_test",
    });

    expect(() =>
      verifyEasyPostWebhookSignature({
        rawBody,
        method: "POST",
        path: "/api/fulfillment/provider/postage/webhooks",
        headers,
        webhookSecret: "whsec_test",
        now: () => new Date("2025-08-19T20:39:00.000Z"),
      }),
    ).toThrow("EasyPost webhook timestamp is outside the allowed tolerance.");
  });

  it("normalizes EasyPost tracker webhook events", async () => {
    const rawBody = JSON.stringify({
      id: "evt_tracker_1",
      object: "Event",
      mode: "production",
      description: "tracker.updated",
      created_at: "2026-05-30T12:00:00Z",
      updated_at: "2026-05-30T12:00:01Z",
      result: {
        id: "trk_provider_1",
        object: "Tracker",
        mode: "production",
        tracking_code: "940000000000000000",
        shipment_id: "shp_provider_1",
        status: "delivered",
        status_detail: "arrived_at_destination",
        updated_at: "2026-05-30T12:00:01Z",
      },
    });
    const timestamp = "Sat, 30 May 2026 12:00:02 -0000";
    const gateway = createEasyPostPostageWebhookGateway({
      webhookSecret: "whsec_test",
      now: () => new Date("2026-05-30T12:00:03.000Z"),
    });

    await expect(
      gateway.processPostageProviderWebhook({
        rawBody,
        method: "POST",
        path: "/api/fulfillment/provider/postage/webhooks",
        headers: signedEasyPostHeaders({
          rawBody,
          timestamp,
          path: "/api/fulfillment/provider/postage/webhooks",
          secret: "whsec_test",
        }),
      }),
    ).resolves.toMatchObject({
      providerEventId: "evt_tracker_1",
      providerName: "easypost",
      providerMode: "production",
      eventKind: "tracking-status",
      providerObjectReference: "trk_provider_1",
      providerShipmentId: "shp_provider_1",
      trackingIdentifier: "940000000000000000",
      status: "delivered",
      statusDetail: "arrived_at_destination",
      occurredAt: "2026-05-30T12:00:01Z",
      receivedAt: "2026-05-30T12:00:03.000Z",
    });
  });

  it("normalizes EasyPost refund webhook events with shipment matching fields", async () => {
    const rawBody = JSON.stringify({
      id: "evt_refund_1",
      object: "Event",
      mode: "production",
      description: "refund.successful",
      status: "completed",
      created_at: "2026-05-30T12:00:00Z",
      updated_at: "2026-05-30T12:00:02Z",
      result: {
        id: "rfnd_provider_1",
        object: "Refund",
        mode: "production",
        tracking_code: "940000000000000000",
        shipment_id: "shp_provider_1",
        status: "refunded",
        updated_at: "2026-05-30T12:00:02Z",
      },
    });
    const timestamp = "Sat, 30 May 2026 12:00:03 -0000";
    const gateway = createEasyPostPostageWebhookGateway({
      webhookSecret: "whsec_test",
      now: () => new Date("2026-05-30T12:00:04.000Z"),
    });

    await expect(
      gateway.processPostageProviderWebhook({
        rawBody,
        method: "POST",
        path: "/api/fulfillment/provider/postage/webhooks",
        headers: signedEasyPostHeaders({
          rawBody,
          timestamp,
          path: "/api/fulfillment/provider/postage/webhooks",
          secret: "whsec_test",
        }),
      }),
    ).resolves.toMatchObject({
      providerEventId: "evt_refund_1",
      providerName: "easypost",
      providerMode: "production",
      eventKind: "refund-status",
      providerObjectReference: "rfnd_provider_1",
      providerShipmentId: "shp_provider_1",
      trackingIdentifier: "940000000000000000",
      status: "refunded",
      occurredAt: "2026-05-30T12:00:02Z",
      receivedAt: "2026-05-30T12:00:04.000Z",
    });
  });
});

function signedEasyPostHeaders(input: Readonly<{ rawBody: string; timestamp: string; path: string; secret: string }>) {
  const signedPayload = `${input.timestamp}POST${input.path}${input.rawBody}`;
  const signature = createHmac("sha256", input.secret).update(signedPayload, "utf8").digest("hex");

  return new Headers({
    "x-timestamp": input.timestamp,
    "x-path": input.path,
    "x-hmac-signature-v2": `hmac-sha256-hex=${signature}`,
  });
}
