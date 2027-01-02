//! `LISTING_EVIDENCE_LAUNCH_POLICY_VALUE`, which applies where no stored policy
//! does. A TypeScript test compares both constants with the incumbent's.

pub const POLICY: &str = r#"{
  "schemaVersion": 1,
  "policyName": "Marketplace Listing Evidence Policy",
  "lifecycle": "active",
  "sourcePolicyDocumentId": null,
  "validation": null,
  "rules": [
    {
      "ruleId": "condition-mint",
      "explanationCode": "listing-evidence.condition-evidence",
      "priority": 100,
      "selector": {
        "catalogItemIds": [],
        "productIds": [],
        "blueprintIds": [],
        "categoryIds": [],
        "options": [
          {
            "dimensionId": "dim_seed_condition",
            "optionId": "chc_seed_condition_mint"
          }
        ],
        "gradedItem": null,
        "priceBand": null,
        "seller": {
          "minimumReviewCount": null,
          "badgeKeys": [],
          "riskLevels": []
        }
      },
      "outcome": {
        "minimumPhotoCount": 1,
        "requiredSlots": [
          {
            "slotId": "condition",
            "viewKind": "condition",
            "minimumWidthPixels": null,
            "minimumHeightPixels": null,
            "maximumAgeHours": null
          }
        ],
        "sellerTrust": null,
        "buyerAcknowledgment": "none"
      }
    },
    {
      "ruleId": "condition-pristine",
      "explanationCode": "listing-evidence.condition-evidence",
      "priority": 110,
      "selector": {
        "catalogItemIds": [],
        "productIds": [],
        "blueprintIds": [],
        "categoryIds": [],
        "options": [
          {
            "dimensionId": "dim_seed_condition",
            "optionId": "chc_seed_condition_pristine"
          }
        ],
        "gradedItem": null,
        "priceBand": null,
        "seller": {
          "minimumReviewCount": null,
          "badgeKeys": [],
          "riskLevels": []
        }
      },
      "outcome": {
        "minimumPhotoCount": 1,
        "requiredSlots": [
          {
            "slotId": "condition",
            "viewKind": "condition",
            "minimumWidthPixels": null,
            "minimumHeightPixels": null,
            "maximumAgeHours": null
          }
        ],
        "sellerTrust": null,
        "buyerAcknowledgment": "none"
      }
    },
    {
      "ruleId": "condition-damaged",
      "explanationCode": "listing-evidence.condition-evidence",
      "priority": 120,
      "selector": {
        "catalogItemIds": [],
        "productIds": [],
        "blueprintIds": [],
        "categoryIds": [],
        "options": [
          {
            "dimensionId": "dim_seed_condition",
            "optionId": "chc_seed_condition_damaged"
          }
        ],
        "gradedItem": null,
        "priceBand": null,
        "seller": {
          "minimumReviewCount": null,
          "badgeKeys": [],
          "riskLevels": []
        }
      },
      "outcome": {
        "minimumPhotoCount": 2,
        "requiredSlots": [
          {
            "slotId": "front",
            "viewKind": "front",
            "minimumWidthPixels": null,
            "minimumHeightPixels": null,
            "maximumAgeHours": null
          },
          {
            "slotId": "back",
            "viewKind": "back",
            "minimumWidthPixels": null,
            "minimumHeightPixels": null,
            "maximumAgeHours": null
          }
        ],
        "sellerTrust": null,
        "buyerAcknowledgment": "none"
      }
    },
    {
      "ruleId": "graded-item-views",
      "explanationCode": "listing-evidence.graded-item",
      "priority": 200,
      "selector": {
        "catalogItemIds": [],
        "productIds": [],
        "blueprintIds": [],
        "categoryIds": [],
        "options": [],
        "gradedItem": true,
        "priceBand": null,
        "seller": {
          "minimumReviewCount": null,
          "badgeKeys": [],
          "riskLevels": []
        }
      },
      "outcome": {
        "minimumPhotoCount": 2,
        "requiredSlots": [
          {
            "slotId": "front",
            "viewKind": "front",
            "minimumWidthPixels": null,
            "minimumHeightPixels": null,
            "maximumAgeHours": null
          },
          {
            "slotId": "back",
            "viewKind": "back",
            "minimumWidthPixels": null,
            "minimumHeightPixels": null,
            "maximumAgeHours": null
          }
        ],
        "sellerTrust": null,
        "buyerAcknowledgment": "none"
      }
    },
    {
      "ruleId": "high-dollar-evidence",
      "explanationCode": "listing-evidence.high-dollar",
      "priority": 300,
      "selector": {
        "catalogItemIds": [],
        "productIds": [],
        "blueprintIds": [],
        "categoryIds": [],
        "options": [],
        "gradedItem": null,
        "priceBand": {
          "minimumAmount": "250.00",
          "maximumAmount": null
        },
        "seller": {
          "minimumReviewCount": null,
          "badgeKeys": [],
          "riskLevels": []
        }
      },
      "outcome": {
        "minimumPhotoCount": 1,
        "requiredSlots": [],
        "sellerTrust": {
          "satisfaction": "any",
          "minimumReviewCount": 3,
          "acceptedBadgeKeys": [
            "trusted-seller"
          ]
        },
        "buyerAcknowledgment": "none"
      }
    },
    {
      "ruleId": "certificate-format-psa",
      "explanationCode": "listing-evidence.certificate-format",
      "priority": 400,
      "selector": {
        "catalogItemIds": [],
        "productIds": [],
        "blueprintIds": [],
        "categoryIds": [],
        "options": [
          {
            "dimensionId": "dim_seed_grading_company",
            "optionId": "chc_seed_grading_company_psa"
          }
        ],
        "gradedItem": null,
        "priceBand": null,
        "seller": {
          "minimumReviewCount": null,
          "badgeKeys": [],
          "riskLevels": []
        }
      },
      "outcome": {
        "minimumPhotoCount": 0,
        "requiredSlots": [],
        "sellerTrust": null,
        "buyerAcknowledgment": "none",
        "certificateNumber": {
          "minimumDigits": 8,
          "maximumDigits": 10
        }
      }
    },
    {
      "ruleId": "certificate-format-bgs",
      "explanationCode": "listing-evidence.certificate-format",
      "priority": 410,
      "selector": {
        "catalogItemIds": [],
        "productIds": [],
        "blueprintIds": [],
        "categoryIds": [],
        "options": [
          {
            "dimensionId": "dim_seed_grading_company",
            "optionId": "chc_seed_grading_company_bgs"
          }
        ],
        "gradedItem": null,
        "priceBand": null,
        "seller": {
          "minimumReviewCount": null,
          "badgeKeys": [],
          "riskLevels": []
        }
      },
      "outcome": {
        "minimumPhotoCount": 0,
        "requiredSlots": [],
        "sellerTrust": null,
        "buyerAcknowledgment": "none",
        "certificateNumber": {
          "minimumDigits": 8,
          "maximumDigits": 10
        }
      }
    },
    {
      "ruleId": "certificate-format-cgc",
      "explanationCode": "listing-evidence.certificate-format",
      "priority": 420,
      "selector": {
        "catalogItemIds": [],
        "productIds": [],
        "blueprintIds": [],
        "categoryIds": [],
        "options": [
          {
            "dimensionId": "dim_seed_grading_company",
            "optionId": "chc_seed_grading_company_cgc"
          }
        ],
        "gradedItem": null,
        "priceBand": null,
        "seller": {
          "minimumReviewCount": null,
          "badgeKeys": [],
          "riskLevels": []
        }
      },
      "outcome": {
        "minimumPhotoCount": 0,
        "requiredSlots": [],
        "sellerTrust": null,
        "buyerAcknowledgment": "none",
        "certificateNumber": {
          "minimumDigits": 7,
          "maximumDigits": 13
        }
      }
    },
    {
      "ruleId": "certificate-format-sgc",
      "explanationCode": "listing-evidence.certificate-format",
      "priority": 430,
      "selector": {
        "catalogItemIds": [],
        "productIds": [],
        "blueprintIds": [],
        "categoryIds": [],
        "options": [
          {
            "dimensionId": "dim_seed_grading_company",
            "optionId": "chc_seed_grading_company_sgc"
          }
        ],
        "gradedItem": null,
        "priceBand": null,
        "seller": {
          "minimumReviewCount": null,
          "badgeKeys": [],
          "riskLevels": []
        }
      },
      "outcome": {
        "minimumPhotoCount": 0,
        "requiredSlots": [],
        "sellerTrust": null,
        "buyerAcknowledgment": "none",
        "certificateNumber": {
          "minimumDigits": 6,
          "maximumDigits": 10
        }
      }
    }
  ]
}"#;

/// `listingEvidencePolicyHash` of it.
pub const HASH: &str = "sha256:f6f5d0226a64f56437268704b6f0800f49d2492f0d3fd33dad93f3b6c6bf5d0b";
