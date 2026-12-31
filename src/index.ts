import * as grpc from "@grpc/grpc-js"
import * as protoLoader from "@grpc/proto-loader"
import * as path from "path"

import { z } from "zod"

import { Server, createMcpHandler } from "@modelcontextprotocol/server"

import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"

import { toNodeHandler } from "@modelcontextprotocol/node"

import { downgradeLegacyEnvelope } from "./protocolDowngrade"

import {
  batchGrouping,
  legacyGrouping,
  legacyMethodologyZod,
  toBatchHospitalCostResults,
  toCodePriceDistributionResponse,
  toHospitalCostResult,
  toListHospitalCodeCostsResponse,
  toProviderOrderBy
} from "./legacyCostMapping"

import * as http from "http"
import { randomUUID } from "crypto"

const grpcHost = process.env.GRPC_HOST
if (!grpcHost) {
  process.stderr.write("FATAL: GRPC_HOST env var is not set\n")
  process.exit(1)
}

// Defaults to TLS so production (no env override) stays secure.
// Set GRPC_INSECURE=true for local dev against a plaintext gRPC server.
const grpcCredentials =
  process.env.GRPC_INSECURE === "true" || process.env.GRPC_INSECURE === "1"
    ? grpc.credentials.createInsecure()
    : grpc.credentials.createSsl()

const logStream = process.env.TRANSPORT === "http" ? process.stdout : process.stderr

function log(level: "INFO" | "WARN" | "ERROR", message: string, extra?: Record<string, unknown>) {
  logStream.write(JSON.stringify({ severity: level, message, ...extra }) + "\n")
}

function stripSyntheticOneofs(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, nestedValue) =>
      key.startsWith("_") ? undefined : nestedValue
    )
  )
}

const codeCostStatsSchema = {
  type: "object",
  properties: {
    code_type: { type: "string" },
    code: { type: "string" },
    min: { type: "string" },
    max: { type: "string" },
    avg: { type: "string" },
    median: { type: "string" },
    std_dev: { type: "string" },
    sample_count_sum_min: {
      type: "string",
      description: "Lower bound on the summed CMS sample-remittance count across contributing payer rows, as a decimal string (int64 - see protoLoaderOptions.longs). Equal to sample_count_sum_max unless a de-identified '1 through 10' row narrowed it to a range."
    },
    sample_count_sum_max: {
      type: "string",
      description: "Upper bound on the summed CMS sample-remittance count across contributing payer rows, as a decimal string (int64 - see protoLoaderOptions.longs). Equal to sample_count_sum_min unless a de-identified '1 through 10' row narrowed it to a range."
    },
    sample_count_exact: {
      type: "boolean",
      description: "True iff sample_count_sum_min == sample_count_sum_max, i.e. no contributing row was a de-identified '1 through 10' range."
    }
  }
}

const hospitalDescriptionSchema = {
  type: "object",
  properties: {
    hospital_name: { type: "string" },
    location: { type: "string" },
    code_description: { type: "string" },
    methodology_note: { type: "string" }
  }
}

const methodologyCostResultSchema = {
  type: "object",
  properties: {
    methodology: {
      type: "string",
      description: "Methodology this entry is scoped to. Empty when aggregated across all methodologies (the request's methodology filter was left empty)."
    },
    found: {
      type: "boolean",
      description: "Whether a matching chargemaster cost record was found for this methodology."
    },
    cost: { ...codeCostStatsSchema, type: ["object", "null"] as any },
    description: { ...hospitalDescriptionSchema, type: ["object", "null"] as any }
  }
}

const hospitalChargemasterCostOutputSchema = {
  type: "object",
  properties: {
    hospital: {
      type: "string",
      description: "Hospital name returned by the MedPrice AI backend."
    },
    found: {
      type: "boolean",
      description: "True if at least one entry in results was found."
    },
    hospital_id: {
      type: "string",
      description: "Opaque hospital identifier to use with get_hospital_chargemaster_cost or list_hospitals."
    },
    results: {
      type: "array",
      description: "One entry per requested methodology, in request order - or, when the methodologies filter was left empty, exactly one aggregate entry.",
      items: methodologyCostResultSchema
    }
  }
}

const hospitalCostResultSchema = {
  type: "object",
  properties: {
    hospital: {
      type: "string",
      description: "Hospital name returned by the MedPrice AI backend."
    },
    found: {
      type: "boolean",
      description: "True if at least one entry in results was found."
    },
    hospital_id: {
      type: "string",
      description: "Opaque hospital identifier to use with get_hospital_chargemaster_cost or list_hospitals."
    },
    results: {
      type: "array",
      description: "One entry per requested methodology, in request order - or, when the methodology filter was left empty, exactly one aggregate entry.",
      items: methodologyCostResultSchema
    }
  }
}

const batchHospitalChargemasterCostOutputSchema = {
  type: "object",
  properties: {
    results: {
      type: "array",
      description: "One entry per requested code, in request order - found=false (not omitted) when this hospital has no data for that code.",
      items: hospitalCostResultSchema
    }
  }
}

const listHospitalCodeCostsOutputSchema = {
  type: "object",
  properties: {
    results: {
      type: "array",
      description: "One entry per hospital with a matching chargemaster entry for this code (its latest revision only) - hospitals with no data for this code are omitted, not returned with found=false.",
      items: hospitalCostResultSchema
    },
    next_page_token: {
      type: "string",
      description: "Opaque pagination token, empty when there are no more results."
    },
    total_count: {
      type: "integer",
      description: "Total number of matching results across all pages, not just this page's results.length. Compare against results.length (plus any prior pages) to confirm you have the complete set before concluding a hospital or code has no data."
    }
  }
}

const listHospitalsOutputSchema = {
  type: "object",
  properties: {
    hospitals: {
      type: "array",
      items: {
        type: "object",
        properties: {
          hospital_id: {
            type: "string",
            description: "Opaque hospital identifier to use with get_hospital_chargemaster_cost."
          },
          ein: {
            type: "string",
            description: "Employer Identification Number for the hospital legal entity."
          },
          hospital_name: { type: "string" },
          locations: {
            type: "array",
            description: "Deprecated - use structured_locations instead.",
            items: { type: "string" }
          },
          states: {
            type: "array",
            description: "The hospital's distinct states (USPS codes), sorted; empty only when no location has a state.",
            items: { type: "string" }
          },
          aliases: {
            type: "array",
            description: "Other names the hospital goes by: the location names its latest filing gives, often the public name where hospital_name is the legal entity (e.g. hospital_name \"VHS OF PHOENIX INC\" has alias \"Abrazo Central Hospital\"). Can also be a health system's clinics or service lines. query matches these as well as hospital_name. Empty when the filing names none.",
            items: { type: "string" }
          },
          structured_locations: {
            type: "array",
            description: "Same addresses as locations, plus geocoded coordinates where available.",
            items: {
              type: "object",
              properties: {
                address: { type: "string" },
                state: { type: "string", description: "Two-letter USPS state code of the address; absent when unknown." },
                lat: { type: "number" },
                lng: { type: "number" },
                precision: {
                  type: "string",
                  enum: ["LOCATION_PRECISION_UNKNOWN", "LOCATION_PRECISION_STREET", "LOCATION_PRECISION_CITY"],
                  description: "Geocoding precision: STREET is a full street-address match, CITY is a city/state fallback, UNKNOWN means not yet geocoded or precision wasn't recorded."
                }
              }
            }
          },
          last_updated_on: {
            type: "string",
            description: "ISO-8601 date the source file was last updated. Duplicates the last (most recent) entry in revisions."
          },
          revisions: {
            type: "array",
            description: "Every known revision of this hospital's filing, oldest first. Usually a single entry.",
            items: {
              type: "object",
              properties: {
                revision_date: {
                  type: "string",
                  description: "ISO-8601 date this revision's source file was last updated on."
                },
                has_payer_data: {
                  type: "boolean",
                  description: "Whether this revision included payer-specific negotiated-rate data, as opposed to gross/cash price only."
                },
                revision_id: {
                  type: "string",
                  description: "Opaque handle for this specific revision - pass back as revision_id to get_hospital_chargemaster_cost to price this revision instead of the hospital's latest one."
                },
                added_at: {
                  type: "string",
                  description: "ISO-8601 UTC timestamp of when medprice itself ingested this revision (server-set at insert time) - not derived from revision_date/last_updated_on, which reflects the source file's own self-reported update date and can lag well behind actual ingestion. Useful for sorting/highlighting by 'recently added to medprice' rather than 'recently updated by the hospital'."
                }
              }
            }
          }
        }
      }
    },
    next_page_token: {
      type: "string",
      description: "Opaque pagination token, empty when there are no more results."
    },
    total_count: {
      type: "integer",
      description: "Total number of hospitals matching this query, across all pages, not just this page's hospitals.length. Compare against hospitals.length (plus any prior pages) before concluding the full hospital list has been seen - e.g. before answering 'does medprice.ai support any hospitals in state X' or similar completeness questions."
    }
  }
}

const listCodeTypesOutputSchema = {
  type: "object",
  properties: {
    code_types: {
      type: "array",
      description: "One entry per distinct code_type present in the catalog, most code-rich first. Unpaginated.",
      items: {
        type: "object",
        properties: {
          code_type: { type: "string", description: "e.g. \"CPT\"" },
          code_count: {
            type: "integer",
            description: "Distinct codes catalogued under this type."
          },
          total_hospital_reports: {
            type: "integer",
            description: "Sum of hospital_count across every code under this type - NOT a distinct-hospital count (a hospital reporting many codes under one type is counted once per code)."
          }
        }
      }
    }
  }
}

const listCodesOutputSchema = {
  type: "object",
  properties: {
    codes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          code: { type: "string" },
          raw_description: {
            type: "string",
            description: "Raw chargemaster text, picked across reporting hospitals. Not necessarily a human-readable procedure name."
          },
          hospital_count: {
            type: "integer",
            description: "Distinct hospitals reporting this code (latest revision only)."
          },
          sample_count_min: {
            type: "string",
            description: "Lower bound on the CMS sample-remittance count, as a decimal string (int64 - see protoLoaderOptions.longs). By default (no hospital_id in the request) this sums every reporting hospital's contributing payer rows, network-wide; when the request scopes to a hospital_id, it's that one hospital's own sample count for this code instead. Equal to sample_count_max unless a de-identified '1 through 10' row narrowed it to a range."
          },
          sample_count_max: {
            type: "string",
            description: "Upper bound on the CMS sample-remittance count, as a decimal string (int64 - see protoLoaderOptions.longs), same network-wide-vs-hospital-scoped convention as sample_count_min. Equal to sample_count_min unless a de-identified '1 through 10' row narrowed it to a range."
          },
          sample_count_exact: {
            type: "boolean",
            description: "True iff sample_count_min == sample_count_max, i.e. no contributing row was a de-identified '1 through 10' range."
          },
          code_type: {
            type: "string",
            description: "This code's type, e.g. \"CPT\". Always set - distinguishes hits when query was searched across code types (code_type left empty in the request)."
          },
          ai_description: {
            type: "string",
            description: "LLM-normalized, human-readable description. Empty when not yet backfilled - fall back to raw_description."
          },
          median_price: {
            type: "number",
            description: "Network-wide price: the median of the hospitals' average prices for this code, taken over all billing classes, methodologies and settings (so facility and professional fees are blended). Unset when no hospital has a positive average price. Always network-wide, even when hospital_id is set."
          },
          price_spread: {
            type: "number",
            description: "p90 / p10 of the hospitals' average prices for this code. Unset when median_price is."
          },
          priced_hospital_count: {
            type: "integer",
            description: "Hospitals with a positive average price behind median_price and price_spread."
          },
          facility_median_price: {
            type: "number",
            description: "Network-wide median over hospitals of each hospital's average price under the facility billing class (unlike median_price, not blended). Unset when no hospital files the class. Network-wide even when hospital_id is set."
          },
          professional_median_price: {
            type: "number",
            description: "As facility_median_price, for the professional billing class."
          },
          facility_hospital_count: { type: "integer", description: "Hospitals behind facility_median_price." },
          professional_hospital_count: { type: "integer", description: "Hospitals behind professional_median_price." },
          facility_share: {
            type: "number",
            description: "facility_median_price / (facility + professional median) as a percent with 2 decimals; the professional share is 100 minus it. Unset unless both medians are."
          },
          priced_at: {
            type: "object",
            description: "When the snapshot the price figures come from was published (protobuf Timestamp: seconds, nanos); recomputed with each snapshot.",
            properties: { seconds: { type: "string" }, nanos: { type: "integer" } }
          }
        }
      }
    },
    next_page_token: {
      type: "string",
      description: "Opaque pagination token, empty when there are no more results."
    },
    total_count: {
      type: "integer",
      description: "Total number of matching codes across all pages."
    }
  }
}

const hospitalPricePointSchema = {
  type: ["object", "null"],
  description: "A real hospital and its price for the code, used to name a hospital at a percentile. Unset (absent or empty hospital_id) when hospital_count is 0.",
  properties: {
    hospital_id: { type: "string", description: "Opaque handle - pass back as hospital_id to other tools." },
    hospital_name: { type: "string" },
    location: { type: "string" },
    price: { type: "number", description: "This hospital's value of the requested statistic." }
  }
}

const getCodePriceDistributionOutputSchema = {
  type: "object",
  description: "A statistic ACROSS hospitals of one per-hospital value (the request's statistic: each hospital's average, median, min or max price). E.g. with statistic MEDIAN, `median` is the median across hospitals of each hospital's median price.",
  properties: {
    hospital_count: { type: "integer", description: "Hospitals with a positive value for the code on their latest revision (and at least min_sample_count samples, if set). 0 means every other field is unset." },
    min: { type: "number" },
    p10: { type: "number" },
    q1: { type: "number", description: "25th percentile." },
    median: { type: "number" },
    q3: { type: "number", description: "75th percentile." },
    p90: { type: "number" },
    max: { type: "number" },
    std_dev: { type: "number", description: "Population standard deviation of the per-hospital values." },
    histogram_lo: { type: "number", description: "Lower edge of the first histogram bar (the minimum)." },
    histogram_hi: { type: "number", description: "Upper edge of the last bar: min(max, 1.35 * p90), or min + 1 when that is not above the minimum. Hospitals priced above this are counted in overflow_count." },
    histogram_bins: {
      type: "array",
      description: "Hospital count per equal-width bar from histogram_lo to histogram_hi; the last bar includes its upper edge.",
      items: { type: "integer" }
    },
    overflow_count: { type: "integer", description: "Hospitals priced above histogram_hi." },
    min_hospital: hospitalPricePointSchema,
    p10_hospital: hospitalPricePointSchema,
    q1_hospital: hospitalPricePointSchema,
    median_hospital: hospitalPricePointSchema,
    q3_hospital: hospitalPricePointSchema,
    p90_hospital: hospitalPricePointSchema,
    max_hospital: hospitalPricePointSchema,
    mean: { type: "number", description: "Mean across hospitals of the request's statistic (a national average). 0 when hospital_count is 0." },
    mean_hospital: hospitalPricePointSchema,
    hospitals_below_reference: { type: "integer", description: "Hospitals priced strictly below the request's reference_price; 0 when it was not set." }
  }
}

const protoLoaderOptions: protoLoader.Options = {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true
}

let client: any
let registryClient: any
let providerClient: any
let payerClient: any

try {
  const costPackage = grpc.loadPackageDefinition(
    protoLoader.loadSync(
      path.resolve(__dirname, "../proto/hospital_code_cost.proto"),
      protoLoaderOptions
    )
  ) as any

  client = new costPackage.ai.medprice.api.HospitalCodeCostService(
    grpcHost,
    grpcCredentials
  )

  const registryPackage = grpc.loadPackageDefinition(
    protoLoader.loadSync(
      path.resolve(__dirname, "../proto/hospital_registry.proto"),
      protoLoaderOptions
    )
  ) as any

  registryClient = new registryPackage.ai.medprice.api.HospitalRegistryService(
    grpcHost,
    grpcCredentials
  )

  const providerPackage = grpc.loadPackageDefinition(
    protoLoader.loadSync(
      path.resolve(__dirname, "../proto/provider_code_cost.proto"),
      protoLoaderOptions
    )
  ) as any

  providerClient = new providerPackage.ai.medprice.api.ProviderCodeCostService(
    grpcHost,
    grpcCredentials
  )

  const payerPackage = grpc.loadPackageDefinition(
    protoLoader.loadSync(
      path.resolve(__dirname, "../proto/payer_code_cost.proto"),
      protoLoaderOptions
    )
  ) as any

  payerClient = new payerPackage.ai.medprice.api.PayerCodeCostService(
    grpcHost,
    grpcCredentials
  )

  log("INFO", "proto loaded, gRPC clients ready", {
    grpc_host: grpcHost,
    grpc_tls: process.env.GRPC_INSECURE !== "true"
  })
} catch (err) {
  log("ERROR", "FATAL: failed to initialize gRPC client", { error: String(err) })
  process.exit(1)
}


const BILLING_CLASSES = ["BILLING_CLASS_UNSPECIFIED", "BILLING_CLASS_PROFESSIONAL", "BILLING_CLASS_FACILITY", "BILLING_CLASS_BOTH", "BILLING_CLASS_UNKNOWN"] as const
const METHODOLOGIES = ["METHODOLOGY_UNSPECIFIED", "METHODOLOGY_CASE_RATE", "METHODOLOGY_FEE_SCHEDULE", "METHODOLOGY_OTHER", "METHODOLOGY_PERCENT_OF_TOTAL_BILLED_CHARGES", "METHODOLOGY_PER_DIEM", "METHODOLOGY_UNKNOWN"] as const
const SETTINGS = ["SETTING_UNSPECIFIED", "SETTING_INPATIENT", "SETTING_OUTPATIENT", "SETTING_BOTH", "SETTING_UNKNOWN"] as const
const PROVIDER_ORDERS = [
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_UNSPECIFIED",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_AVG_ASC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_AVG_DESC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_MEDIAN_ASC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_MEDIAN_DESC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_MIN_ASC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_MIN_DESC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_MAX_ASC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_MAX_DESC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_HOSPITAL_ID",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_RELEVANCE",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_SAMPLE_COUNT_DESC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_SAMPLE_COUNT_ASC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_STD_DEV_ASC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_STD_DEV_DESC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_COEFFICIENT_OF_VARIATION_ASC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_COEFFICIENT_OF_VARIATION_DESC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_MEDIAN_PCT_ASC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_MEDIAN_PCT_DESC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_AVG_PCT_ASC",
  "HOSPITAL_PROVIDER_CODE_COST_ORDER_AVG_PCT_DESC"
] as const

const CODE_SORTS = [
  "CODE_SORT_UNSPECIFIED",
  "CODE_SORT_HOSPITAL_COUNT_DESC",
  "CODE_SORT_SAMPLE_COUNT_DESC",
  "CODE_SORT_CODE_DESC",
  "CODE_SORT_RELEVANCE",
  "CODE_SORT_HOSPITAL_COUNT_ASC",
  "CODE_SORT_SAMPLE_COUNT_ASC",
  "CODE_SORT_MEDIAN_PRICE_DESC",
  "CODE_SORT_MEDIAN_PRICE_ASC",
  "CODE_SORT_PRICE_SPREAD_DESC",
  "CODE_SORT_FACILITY_MEDIAN_PRICE_DESC",
  "CODE_SORT_PROFESSIONAL_MEDIAN_PRICE_DESC",
  "CODE_SORT_FACILITY_SHARE_DESC",
  "CODE_SORT_FACILITY_SHARE_ASC",
  "CODE_SORT_FACILITY_MEDIAN_PRICE_ASC",
  "CODE_SORT_PROFESSIONAL_MEDIAN_PRICE_ASC"
] as const

const STATE_SCHEMA = {
  type: "string",
  description: "Optional two-letter USPS state code (e.g. \"TX\", case-insensitive): only hospitals with a location in that state are counted. A hospital in several states counts in each, so state figures can add up to more than national ones. Empty means every hospital; anything that is not a state code is rejected as INVALID_ARGUMENT."
}

const PRICE_STATISTICS = ["PRICE_STATISTIC_UNSPECIFIED", "PRICE_STATISTIC_AVERAGE", "PRICE_STATISTIC_MEDIAN", "PRICE_STATISTIC_MIN", "PRICE_STATISTIC_MAX", "PRICE_STATISTIC_PERCENT_OF_CHARGES_AVERAGE", "PRICE_STATISTIC_PERCENT_OF_CHARGES_MEDIAN"] as const

const PAYER_HOSPITAL_ORDERS = [
  "PAYER_HOSPITAL_ORDER_UNSPECIFIED",
  "PAYER_HOSPITAL_ORDER_RATE_ROWS_DESC",
  "PAYER_HOSPITAL_ORDER_PLAN_COUNT_DESC",
  "PAYER_HOSPITAL_ORDER_HOSPITAL_NAME"
] as const

const PAYER_ORDERS = [
  "HOSPITAL_PAYER_RATE_ORDER_UNSPECIFIED",
  "AVG_ASC",
  "AVG_DESC",
  "MIN_ASC",
  "MAX_DESC",
  "HOSPITAL_NAME",
  "MEDIAN_ASC",
  "MEDIAN_DESC",
  "MIN_DESC",
  "MAX_ASC",
  "STD_DEV_ASC",
  "STD_DEV_DESC",
  "COEFFICIENT_OF_VARIATION_ASC",
  "COEFFICIENT_OF_VARIATION_DESC",
  "SAMPLE_COUNT_ASC",
  "SAMPLE_COUNT_DESC",
  "MEDIAN_PCT_ASC",
  "MEDIAN_PCT_DESC",
  "AVG_PCT_ASC",
  "AVG_PCT_DESC"
] as const

const GROUP_BYS = [
  "GROUP_BY_PER_COMBINATION",
  "GROUP_BY_BILLING_CLASS",
  "GROUP_BY_METHODOLOGY",
  "GROUP_BY_ALL",
  "GROUP_BY_FACILITY_PLUS_PROFESSIONAL",
  "GROUP_BY_BILLING_CLASS_METHODOLOGY",
  "GROUP_BY_ALL_EXCEPT_PER_DIEM"
] as const

const groupByZod = z.enum(GROUP_BYS).optional()

// Payer RPCs take their own enum (upstream #2105): same numbers as the shared
// GroupBy's first four, PAYER_-prefixed names, no FACILITY_PLUS_PROFESSIONAL.
const PAYER_GROUP_BYS = [
  "PAYER_GROUP_BY_PER_COMBINATION",
  "PAYER_GROUP_BY_BILLING_CLASS",
  "PAYER_GROUP_BY_METHODOLOGY",
  "PAYER_GROUP_BY_ALL",
  "PAYER_GROUP_BY_ALL_EXCEPT_PER_DIEM"
] as const
const payerGroupByZod = z.enum(PAYER_GROUP_BYS).optional()
const payerGroupBySchema = {
  type: "string",
  enum: [...PAYER_GROUP_BYS],
  description: "How a hospital's rates are grouped (default PAYER_GROUP_BY_PER_COMBINATION: per billing class + methodology + setting). The filter must name every term the grouping keeps (PAYER_GROUP_BY_ALL with no filter, PAYER_GROUP_BY_BILLING_CLASS plus a billing_class, PAYER_GROUP_BY_METHODOLOGY plus a methodology, per-combination all three; PAYER_GROUP_BY_ALL_EXCEPT_PER_DIEM is one figure like ALL but without the per diem rows, so a day rate does not pull a stay's price down), else INVALID_ARGUMENT."
}

const groupBySchema = {
  type: "string",
  enum: [...GROUP_BYS],
  description: "Which rows exist: one per billing class + methodology + setting (GROUP_BY_PER_COMBINATION, the default), per billing class, per methodology, or GROUP_BY_ALL (one figure over everything, blending billing classes), GROUP_BY_ALL_EXCEPT_PER_DIEM (like ALL but without per diem rows, since a per diem is a price for a day), GROUP_BY_BILLING_CLASS_METHODOLOGY (one row per billing class and methodology, pooled over settings; name both in the filter for one figure per hospital), or GROUP_BY_FACILITY_PLUS_PROFESSIONAL (one row per methodology and setting the hospital files under both the facility and the professional billing class, the two added together, i.e. the combined bill; terms are methodology and setting, no billing class; no row where there is no professional counterpart). Applied before filter, which may name only the terms the grouping still keeps (e.g. GROUP_BY_BILLING_CLASS with a methodology filter, or GROUP_BY_ALL with any filter, is rejected as INVALID_ARGUMENT)."
}

const priceTermsFilterZod = z.object({
  billing_class: z.enum(BILLING_CLASSES).optional(),
  methodology: z.enum(METHODOLOGIES).optional(),
  setting: z.enum(SETTINGS).optional()
}).optional()

const priceTermsFilterSchema = {
  type: "object",
  description: "Keeps only some of the grouped rows (see group_by). Each field left out matches any value; set a field (even to its *_UNSPECIFIED value, which means 'not filed') to require it. Billing classes are never blended: a facility fee and a professional fee are separate bills.",
  properties: {
    billing_class: { type: "string", enum: [...BILLING_CLASSES] },
    methodology: { type: "string", enum: [...METHODOLOGIES] },
    setting: { type: "string", enum: [...SETTINGS] }
  }
}

// Builds a PriceTermsFilter for the wire: fields left undefined stay unset (proto3 `optional`).
const toPriceTermsFilter = (f: z.infer<typeof priceTermsFilterZod>) => {
  if (!f) return undefined
  return Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined))
}

// A tools/call for a tool this server doesn't have: stays a JSON-RPC protocol
// error, as the MCP spec asks. Every other failure becomes a tool result.
class UnknownToolError extends Error {}

// Text for a failed tool call that the model can act on: zod's issues as
// "field: problem", gRPC errors as "<code> <STATUS>: <backend message>".
const toolErrorText = (err: unknown): string => {
  if (err instanceof z.ZodError) {
    const issues = err.issues.map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`)
    return `Invalid arguments: ${issues.join("; ")}`
  }
  return err instanceof Error ? err.message : String(err)
}

// Returns failed tool calls as results with isError: true instead of JSON-RPC
// errors, so the model sees the message and can retry with fixed arguments.
// Claude's connector directory also counts JSON-RPC errors against a server's
// health, but not errors a tool reports in its own result.
const toolErrorsAsResults = <R, T>(handler: (request: R) => Promise<T>) =>
  async (request: R) => {
    try {
      return await handler(request)
    } catch (err) {
      if (err instanceof UnknownToolError) throw err
      return { content: [{ type: "text" as const, text: toolErrorText(err) }], isError: true }
    }
  }

const toolResult = (response: unknown) => {
  const structuredContent = stripSyntheticOneofs(response)
  return {
    structuredContent,
    content: [{
      type: "text" as const,
      text: JSON.stringify(structuredContent, null, 2)
    }]
  }
}

// Calls a ProviderCodeCostService RPC and returns the raw response.
const callProviderRpcRaw = async (tool: string, method: string, request: object, logFields: Record<string, unknown>, rpcClient: any = providerClient): Promise<any> => {
  log("INFO", "grpc request", { tool, ...logFields })
  const grpcStart = Date.now()

  let response: unknown
  try {
    response = await new Promise((resolve, reject) => {
      rpcClient[method](request, (err: any, resp: any) => {
        if (err) reject(err)
        else resolve(resp)
      })
    })
  } catch (err) {
    log("ERROR", "grpc request failed", { tool, ...logFields, duration_ms: Date.now() - grpcStart, error: String(err) })
    throw err
  }

  log("INFO", "grpc response", { tool, ...logFields, duration_ms: Date.now() - grpcStart })
  return response
}

const callProviderRpc = async (tool: string, method: string, request: object, logFields: Record<string, unknown>, rpcClient: any = providerClient) =>
  toolResult(await callProviderRpcRaw(tool, method, request, logFields, rpcClient))

const FEEDBACK_CATEGORIES = [
  "missing_hospital",
  "missing_code",
  "missing_payer",
  "missing_price",
  "wrong_data",
  "other"
] as const

const FEATURE_PRIORITIES = ["blocked", "workaround", "nice_to_have"] as const

const FEEDBACK_MAX_TEXT = 2000
const FEEDBACK_MAX_FIELD = 200

const toolDefinitions = {
  get_hospital_chargemaster_cost: {
    name: "get_hospital_chargemaster_cost",
    title: "Get hospital chargemaster cost",
    description: "Looks up one hospital's cost stats (min/max/avg/median/std_dev and sample counts) for a code_type/code: a single all-terms figure, or one entry per requested methodology. Served from the hospital-prices serving snapshot, which pools exactly (exact medians), so figures can differ slightly from earlier results of this tool. Like those, each figure still combines facility and professional charges (and all settings) into one number; use get_hospital_provider_code_costs for a per-billing-class breakdown instead. Fails with UNAVAILABLE until the server has opened a snapshot. Fields without a counterpart in the snapshot data are left empty (description.methodology_note).",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        hospital_id: {
          type: "string",
          description: "Opaque hospital identifier from list_hospitals."
        },
        code_type: {
          type: "string",
          description: "Code system the chargemaster/billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC. Hospitals may also support additional proprietary code types not listed here."
        },
        code: { type: "string" },
        methodologies: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "case rate",
              "fee schedule",
              "other",
              "percent of total billed charges",
              "per diem"
            ]
          },
          description: "Pricing methodologies to price, one result per entry in request order. Omit or pass an empty array to get a single aggregate result across all methodologies."
        },
        revision_id: {
          type: "string",
          description: "Optional. A revision_id from list_hospitals' per-hospital revisions array, to price that specific past revision instead of the hospital's latest one. Omit to use the latest revision."
        }
      },
      required: ["hospital_id", "code_type", "code"]
    },
    outputSchema: hospitalChargemasterCostOutputSchema
  },
  batch_get_hospital_chargemaster_cost: {
    name: "batch_get_hospital_chargemaster_cost",
    title: "Batch get hospital chargemaster costs",
    description: "Looks up cost stats for several (code_type, code) pairs at one hospital (identified by hospital_id) in a single call - the batch counterpart to get_hospital_chargemaster_cost. Use this instead of calling get_hospital_chargemaster_cost once per code when pricing a fixed set of codes at one hospital (e.g. cross-linking a curated list of procedures on a hospital's page). Capped at 100 codes per call; a request over that is rejected with INVALID_ARGUMENT rather than silently truncated. Served from the hospital-prices serving snapshot, which pools exactly (exact medians), so figures can differ slightly from earlier results of this tool. Like those, each figure still combines facility and professional charges (and all settings) into one number; use batch_get_hospital_provider_code_costs for a per-billing-class breakdown instead.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        hospital_id: {
          type: "string",
          description: "Opaque hospital identifier from list_hospitals."
        },
        codes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              code_type: {
                type: "string",
                description: "Code system the chargemaster/billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC. Hospitals may also support additional proprietary code types not listed here."
              },
              code: { type: "string" },
              methodologies: {
                type: "array",
                items: {
                  type: "string",
                  enum: [
                    "case rate",
                    "fee schedule",
                    "other",
                    "percent of total billed charges",
                    "per diem"
                  ]
                },
                description: "Pricing methodologies to price for this code, one result per entry in request order. Omit or pass an empty array to get a single aggregate result across all methodologies for this code."
              }
            },
            required: ["code_type", "code"]
          },
          description: "The (code_type, code) pairs to price at this hospital - up to 100 entries. Results come back in this same order."
        },
        revision_id: {
          type: "string",
          description: "Optional. A revision_id from list_hospitals' per-hospital revisions array, to price that specific past revision instead of the hospital's latest one, applied to every code in this batch. Omit to use the latest revision."
        }
      },
      required: ["hospital_id", "codes"]
    },
    outputSchema: batchHospitalChargemasterCostOutputSchema
  },
  list_hospitals: {
    name: "list_hospitals",
    title: "List supported hospitals",
    description: "Returns the hospitals supported by the medprice.ai API, with their hospital_id (opaque handle), EIN, name (hospital_name is the legal entity the price file is filed under; aliases lists other names the hospital goes by, such as its public name), structured_locations (addresses with geocoded coordinates where available), last_updated_on, and revision history (with per-revision has_payer_data, revision_id, and added_at - when medprice itself ingested that revision, as opposed to revision_date's source-file-reported update date). Defaults to returning the entire registry (currently a few hundred hospitals) in one call. If the response's next_page_token is non-empty, the result set was truncated: call this tool again passing that exact value as page_token to get the next page, and keep doing so until next_page_token is empty - do not stop after one page and conclude the list is complete. The response's total_count field (total across all pages) can be compared against how many hospitals you've accumulated so far as a completeness check, e.g. before answering questions like 'does medprice.ai cover any hospitals in Iowa'.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        page_size: {
          type: "integer",
          description: "Maximum number of hospitals to return. Defaults to 500 (covering the entire current registry in one call), capped at 500."
        },
        page_token: {
          type: "string",
          description: "Opaque token from a previous list_hospitals response's next_page_token field. Omit for the first page. Do not pass any other value (e.g. an offset or cursor you construct yourself) here. Only valid with the same query it was issued for."
        },
        query: {
          type: "string",
          description: "Optional case-insensitive hospital-name search: matches substrings of hospital_name and of its aliases (other names the hospital goes by, e.g. \"abrazo\" finds the hospital filed as \"VHS OF PHOENIX INC\"), ranked exact name, name prefix, word-start, then other substrings (ties by name). Blank is treated as unset, which keeps the default hospital_id ordering. total_count counts matches only."
        },
        state: {
          type: "string",
          description: "Optional two-letter USPS state code (e.g. \"TX\", case-insensitive): only hospitals with a location in that state (those whose states contain it). total_count counts matches only. Anything that is not a state code is rejected as INVALID_ARGUMENT. page_token is only valid with the same state it was issued for."
        }
      }
    },
    outputSchema: listHospitalsOutputSchema
  },
  list_hospital_code_costs: {
    name: "list_hospital_code_costs",
    title: "List hospital costs for a billing code",
    description: "Returns cost stats for every hospital with a matching chargemaster entry for a code_type/code. Use this instead of calling get_hospital_chargemaster_cost once per hospital when comparing prices for the same procedure across hospitals (e.g. \"which hospital has the cheapest MS-DRG 652?\"). Defaults to returning every matching hospital (currently at most a few hundred) in one call. If the response's next_page_token is non-empty, the result set was truncated: call this tool again passing that exact value as page_token to get the next page, and keep doing so until next_page_token is empty - do not stop after one page and conclude a hospital has no data for this code. The response's total_count field (total across all pages) can be compared against how many results you've accumulated so far as a completeness check. Served from the hospital-prices serving snapshot, which pools exactly (exact medians), so figures can differ slightly from earlier results of this tool. Like those, each figure still combines facility and professional charges (and all settings) into one number; use list_code_provider_hospitals for a per-billing-class breakdown instead. page_tokens from before this change are not valid.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        code_type: {
          type: "string",
          description: "Code system the chargemaster/billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC. Hospitals may also support additional proprietary code types not listed here."
        },
        code: { type: "string" },
        methodology: {
          type: "string",
          enum: [
            "case rate",
            "fee schedule",
            "other",
            "percent of total billed charges",
            "per diem"
          ],
          description: "Pricing methodology. Omit to aggregate across all methodologies."
        },
        page_size: {
          type: "integer",
          description: "Maximum number of results to return. Defaults to 500 (covering every matching hospital in one call at the current registry size), capped at 500."
        },
        page_token: {
          type: "string",
          description: "Opaque token from a previous list_hospital_code_costs response's next_page_token field. Omit for the first page. Only valid with the same code_type/code/methodology/min_sample_count/query/order_by it was issued for."
        },
        min_sample_count: {
          type: "integer",
          description: "Minimum pricing sample size: only return hospitals whose price is backed by at least this many billing records (compared against the de-identified range's lower bound, so a '1 through 10' row counts as 1). 0 (default) disables the filter. Pass 1 to exclude hospitals with no real sample data at all (most filings report 0/0, indistinguishable from a genuine zero). total_count and next_page_token describe the filtered set. Negative values are rejected."
        },
        query: {
          type: "string",
          description: "Optional case-insensitive hospital-name search, applied to the hospitals that report the code and ranked like list_hospitals' query (exact name, name prefix, word-start, other substrings). Blank is treated as unset. total_count and next_page_token describe the matches only."
        },
        order_by: {
          type: "string",
          enum: [
            "HOSPITAL_COST_ORDER_UNSPECIFIED",
            "HOSPITAL_COST_ORDER_HOSPITAL_ID",
            "HOSPITAL_COST_ORDER_RELEVANCE",
            "HOSPITAL_COST_ORDER_SAMPLE_COUNT_DESC",
            "HOSPITAL_COST_ORDER_SAMPLE_COUNT_ASC",
            "HOSPITAL_COST_ORDER_AVG_ASC",
            "HOSPITAL_COST_ORDER_AVG_DESC",
            "HOSPITAL_COST_ORDER_MEDIAN_ASC",
            "HOSPITAL_COST_ORDER_MEDIAN_DESC",
            "HOSPITAL_COST_ORDER_MIN_ASC",
            "HOSPITAL_COST_ORDER_MIN_DESC",
            "HOSPITAL_COST_ORDER_MAX_ASC",
            "HOSPITAL_COST_ORDER_MAX_DESC",
            "HOSPITAL_COST_ORDER_STD_DEV_ASC",
            "HOSPITAL_COST_ORDER_STD_DEV_DESC",
            "HOSPITAL_COST_ORDER_COEFFICIENT_OF_VARIATION_ASC",
            "HOSPITAL_COST_ORDER_COEFFICIENT_OF_VARIATION_DESC"
          ],
          description: "Result ordering. Unspecified (default) is HOSPITAL_COST_ORDER_RELEVANCE when query is set and HOSPITAL_COST_ORDER_HOSPITAL_ID otherwise. Ties break by hospital_id ascending. SAMPLE_COUNT_DESC/ASC order by the guaranteed pricing sample size (sample_count_sum_min); AVG/MEDIAN/MIN/MAX_ASC/DESC order by that price statistic; the *_ASC orders list hospitals with a 0 value (no price filed) last. STD_DEV_ASC/DESC order by how widely a hospital's own filed prices for the code vary (across payers, plans and settings, so contract mix counts as well as pricing discipline; it grows with price level). COEFFICIENT_OF_VARIATION_ASC/DESC order by std dev / average price, comparable across hospitals and procedures. page_token is only valid with the same order_by it was issued for."
        }
      },
      required: ["code_type", "code"]
    },
    outputSchema: listHospitalCodeCostsOutputSchema
  },
  get_code_price_distribution: {
    name: "get_code_price_distribution",
    title: "Get price distribution for a billing code",
    description: "Returns the distribution of every hospital's price for a code_type/code, computed server-side: min/p10/q1/median/q3/p90/max, standard deviation, a histogram, and the real hospital nearest each percentile. Use this instead of paging through list_hospital_code_costs when you want to know how prices spread across hospitals (e.g. \"is $12k high for MS-DRG 788?\" - pass reference_price to get the number of hospitals priced below it). All figures are in terms of the chosen statistic (default: each hospital's average price). Served from the hospital-prices serving snapshot, which pools exactly (exact medians), so figures can differ slightly from earlier results of this tool. Like those, each figure still combines facility and professional charges (and all settings) into one number; use get_code_provider_price_distribution for a per-billing-class breakdown instead. With statistic MIN/MAX the figure is now the hospital's lowest/highest charge itself, not widened by the filing's per-item minimum/maximum.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        methodology: {
          type: "string",
          enum: [
            "case rate",
            "fee schedule",
            "other",
            "percent of total billed charges",
            "per diem"
          ],
          description: "Pricing methodology. Omit to aggregate across all methodologies."
        },
        min_sample_count: {
          type: "integer",
          description: "Minimum pricing sample size: only include hospitals whose price is backed by at least this many billing records (same semantics as list_hospital_code_costs). 0 (default) disables the filter. Negative values are rejected."
        },
        bin_count: {
          type: "integer",
          description: "Number of histogram bars. Defaults to 16, capped at 200 (larger values are rejected)."
        },
        reference_price: {
          type: "number",
          description: "Optional price to place on the distribution. When positive, hospitals_below_reference counts hospitals priced strictly below it. Negative values are rejected."
        },
        statistic: {
          type: "string",
          enum: [
            "PRICE_STATISTIC_AVERAGE",
            "PRICE_STATISTIC_MEDIAN",
            "PRICE_STATISTIC_MIN",
            "PRICE_STATISTIC_MAX"
          ],
          description: "Which per-hospital figure to distribute: each hospital's average (default), median, lowest filed price, or highest filed price."
        }
      },
      required: ["code_type", "code"]
    },
    outputSchema: getCodePriceDistributionOutputSchema
  },
  get_hospital_provider_code_costs: {
    name: "get_hospital_provider_code_costs",
    title: "Get a hospital's provider charges for a code",
    description: "Returns one hospital's own charges for a (code_type, code), one entry per row of the group_by grouping (default: per billing class, methodology and setting; never blended unless GROUP_BY_ALL), plus an all_terms figure over all of them regardless of grouping. Unlike get_hospital_chargemaster_cost, billing classes are not mixed into one figure. Pass revision_id to answer for a past filing. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        hospital_id: { type: "string", description: "Opaque hospital identifier from list_hospitals." },
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        filter: priceTermsFilterSchema,
        group_by: groupBySchema,
        revision_id: { type: "string", description: "Optional. A revision_id from list_hospitals' per-hospital revisions array. Omit for the latest revision." }
      },
      required: ["hospital_id", "code_type", "code"]
    }
  },
  batch_get_hospital_provider_code_costs: {
    name: "batch_get_hospital_provider_code_costs",
    title: "Batch get a hospital's provider charges",
    description: "Batch counterpart to get_hospital_provider_code_costs: one hospital's provider charges for 1 to 100 codes in a single call, results in request order. A code the hospital doesn't charge is an entry with no costs, not an error. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        hospital_id: { type: "string", description: "Opaque hospital identifier from list_hospitals." },
        codes: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: {
            type: "object",
            properties: {
              code_type: { type: "string" },
              code: { type: "string" }
            },
            required: ["code_type", "code"]
          }
        },
        filter: priceTermsFilterSchema,
        group_by: groupBySchema,
        revision_id: { type: "string", description: "Optional. A revision_id from list_hospitals. Omit for the latest revision." }
      },
      required: ["hospital_id", "codes"]
    }
  },
  list_hospital_provider_codes: {
    name: "list_hospital_provider_codes",
    title: "List the codes a hospital charges",
    description: "Lists the codes one hospital reports on its latest (or a given) revision, as list_codes does, each with that hospital's own all-terms sample counts. Paginated; supports query, sort and code_type like list_codes. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        hospital_id: { type: "string", description: "Opaque hospital identifier from list_hospitals." },
        code_type: { type: "string", description: "Code system to list, e.g. CPT. Required unless query is set; with query it may be left empty to search across code types (CodeSummary.code_type tells the hits apart)." },
        query: { type: "string", description: "Optional case-insensitive search over code prefix and descriptions." },
        sort: {
          type: "string",
          enum: [...CODE_SORTS]
        },
        page_size: { type: "integer" },
        page_token: { type: "string", description: "Opaque next_page_token from a previous response; only valid with the same request fields." },
        revision_id: { type: "string", description: "Optional. A revision_id from list_hospitals. Omit for the latest revision." }
      },
      required: ["hospital_id"]
    }
  },
  list_code_provider_hospitals: {
    name: "list_code_provider_hospitals",
    title: "List hospitals' provider charges for a code",
    description: "Each hospital's charges for a (code_type, code), one row per hospital and group of the group_by grouping (default: per billing class, methodology and setting; GROUP_BY_ALL gives one row per hospital), paginated. The billing-class-aware counterpart to list_hospital_code_costs, good for 'which hospital is cheapest for X'. Defaults/caps page_size at 500; includes total_count and hospital_count. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        filter: priceTermsFilterSchema,
        group_by: groupBySchema,
        order_by: { type: "string", enum: [...PROVIDER_ORDERS], description: "Defaults to relevance when query is set, hospital id otherwise." },
        page_size: { type: "integer" },
        page_token: { type: "string", description: "Opaque next_page_token from a previous response; only valid with the same request fields." },
        min_sample_count: { type: "integer", description: "Only rows backed by at least this many billing records (compared against the sample count's lower bound). Negative values are rejected." },
        state: STATE_SCHEMA,
        query: { type: "string", description: "Optional case-insensitive hospital-name search." }
      },
      required: ["code_type", "code"]
    }
  },
  get_code_provider_price_distribution: {
    name: "get_code_provider_price_distribution",
    title: "Get provider price distribution for a code",
    description: "Distribution (min/p10/q1/median/q3/p90/max, std dev, histogram, nearest hospital per percentile) of one figure per hospital for a code, never blending billing classes. The filter must name every term the group_by grouping keeps (all three of billing_class, methodology and setting for the default; the billing class or the methodology for those groupings; nothing for GROUP_BY_ALL), else INVALID_ARGUMENT; use *_UNSPECIFIED for 'not filed'. Counterpart to get_code_price_distribution. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        filter: priceTermsFilterSchema,
        group_by: groupBySchema,
        min_sample_count: { type: "integer", description: "Only hospitals backed by at least this many billing records. Negative values are rejected." },
        bin_count: { type: "integer", description: "Histogram bars. Defaults to 16, max 200." },
        reference_price: { type: "number", description: "When positive, hospitals_below_reference counts hospitals priced strictly below it." },
        state: STATE_SCHEMA,
        statistic: {
          type: "string",
          enum: ["PRICE_STATISTIC_AVERAGE", "PRICE_STATISTIC_MEDIAN", "PRICE_STATISTIC_MIN", "PRICE_STATISTIC_MAX", "PRICE_STATISTIC_PERCENT_OF_CHARGES_AVERAGE", "PRICE_STATISTIC_PERCENT_OF_CHARGES_MEDIAN"],
          description: "Which per-hospital figure to distribute (default average). The PERCENT_OF_CHARGES_* values distribute the percentage of billed charges of rows filed under the percent-of-total-billed-charges methodology instead of dollars (every value in the response is then in whole percent; hospitals with no such row are left out); best with the methodology named in the filter."
        },
        include_class_breakdown: { type: "boolean", description: "Also return `facility` and `professional` (median and hospital count of each billing class's per-hospital figures, the same as one call per class, no histogram) so a facility-vs-professional comparison needs one call. Both classes are always returned whatever billing class the filter names; they follow state, the filter's methodology and whether group_by is GROUP_BY_ALL_EXCEPT_PER_DIEM." }
      },
      required: ["code_type", "code"]
    }
  },
  get_code_provider_terms_summary: {
    name: "get_code_provider_terms_summary",
    title: "Summarize the price terms hospitals file a code under",
    description: "Which billing classes, methodologies and settings hospitals file a (code_type, code) under, and how many hospitals each group has, so a caller can offer the choices before calling list_code_provider_hospitals or get_code_provider_price_distribution. group_by sets what each entry is a group of (default: one set of terms). A hospital filing several groups is counted in each, so don't sum the entries' hospital_count; use the top-level hospital_count for distinct hospitals. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        group_by: groupBySchema,
        min_sample_count: { type: "integer", description: "Only count hospitals whose figure has at least this many billing records (same rule as list_code_provider_hospitals). Negative values are rejected." },
        state: STATE_SCHEMA
      },
      required: ["code_type", "code"]
    }
  },
  get_hospital_provider_code_cost_history: {
    name: "get_hospital_provider_code_cost_history",
    title: "Get a hospital's charge history for a code",
    description: "One hospital's charges for a (code_type, code) in each of its filings (revisions), oldest first, for charting a price over time: revision_id, revision_date, cms_version and the figures per group_by grouping (default per billing class, methodology and setting; use GROUP_BY_ALL or a filter naming one group so facility and professional fees are not drawn as one line). unbuilt_revision_ids lists filings whose data isn't built yet. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        hospital_id: { type: "string", description: "Opaque hospital identifier from list_hospitals." },
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        filter: priceTermsFilterSchema,
        group_by: groupBySchema
      },
      required: ["hospital_id", "code_type", "code"]
    }
  },
  batch_get_hospital_provider_code_cost_history: {
    name: "batch_get_hospital_provider_code_cost_history",
    title: "Batch get a hospital's charge history for codes",
    description: "Batch counterpart to get_hospital_provider_code_cost_history: one hospital's charges for 1 to 100 codes in each of its filings (revisions), oldest first, in one call (upstream #2287), results in request order. Use for a list of codes with each one's price over time instead of one history call per code. A code the hospital never charges is an entry whose revisions are all empty, not an error. group_by (default per billing class, methodology and setting; use GROUP_BY_ALL or a filter naming one group for one line per code) and filter apply to every code and filing. unbuilt_revision_ids lists filings with no data built yet. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        hospital_id: { type: "string", description: "Opaque hospital identifier from list_hospitals." },
        codes: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: {
            type: "object",
            properties: {
              code_type: { type: "string" },
              code: { type: "string" }
            },
            required: ["code_type", "code"]
          }
        },
        filter: priceTermsFilterSchema,
        group_by: groupBySchema
      },
      required: ["hospital_id", "codes"]
    }
  },
  get_code_provider_state_price_summary: {
    name: "get_code_provider_state_price_summary",
    title: "Summarize a code's hospital prices by state",
    description: "Price summary of a (code_type, code) in every state at once, for a state map: per state and nationally the hospital count, min, p10/p25/median/p75/p90, max, mean and the summed sample counts of each hospital's figure. Each state's figures equal get_code_provider_price_distribution with that state. The filter must name every term the group_by grouping keeps, else INVALID_ARGUMENT. A hospital in several states counts in each. Also returns ai_description and raw_description. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        filter: priceTermsFilterSchema,
        group_by: groupBySchema,
        min_sample_count: { type: "integer", description: "Only hospitals whose figure has at least this many billing records. Negative values are rejected." },
        statistic: {
          type: "string",
          enum: [...PRICE_STATISTICS],
          description: "Which per-hospital figure to summarize (default average)."
        }
      },
      required: ["code_type", "code"]
    }
  },
  get_hospital_code_payer_rate_history: {
    name: "get_hospital_code_payer_rate_history",
    title: "Get a hospital's payer-rate history for a code",
    description: "Every plan rate one hospital files for a (code_type, code) in each of its filings, oldest first, for charting a payer's negotiated rate revision over revision: revision_id, revision_date, cms_version, has_payer_data (empty rates in a filing without payer data says nothing about the code) and the plan rates. Same rate fields as get_hospital_code_payer_rates. Filings held for review are left out. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        hospital_id: { type: "string", description: "A hospital_id from list_hospitals." },
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        filter: priceTermsFilterSchema
      },
      required: ["hospital_id", "code_type", "code"]
    }
  },
  get_code_payer_state_price_summary: {
    name: "get_code_payer_state_price_summary",
    title: "Summarize what payers pay for a code by state",
    description: "Summary of what payers pay for a (code_type, code) in every state at once, for a state map of payer rates: per state and nationally the count, min, p10/p25/median/p75/p90, max and mean of the figures of get_code_payers_price_distribution (one per payer) or, with payer_slug, of get_code_payer_price_distribution (that payer's, one per hospital). The filter must name every term the group_by grouping keeps, else INVALID_ARGUMENT. Also returns ai_description and raw_description. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        payer_slug: { type: "string", description: "Optional payer_slug (e.g. \"aetna\"): summarize that payer's per-hospital figures instead of one figure per payer." },
        group_by: payerGroupBySchema,
        filter: priceTermsFilterSchema,
        statistic: {
          type: "string",
          enum: [...PRICE_STATISTICS],
          description: "Which figure to summarize (default average)."
        },
        min_hospital_count: { type: "integer", description: "Leave out payers filed by fewer hospitals than this (0 or 1: none). Negative is rejected." }
      },
      required: ["code_type", "code"]
    }
  },
  list_code_payers: {
    name: "list_code_payers",
    title: "List payers' negotiated rates for a code",
    description: "Every insurer (payer) with a negotiated rate for a (code_type, code), one summary per payer and billing class/methodology/setting, across hospitals, most hospitals first: hospital_count, count_rate, min/avg/median-of-hospital-averages/max rate and the price terms. Billing classes, methodologies and settings are never blended. Use the returned payer_slug (e.g. \"aetna\") with list_code_payer_hospitals. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        filter: priceTermsFilterSchema,
        state: STATE_SCHEMA
      },
      required: ["code_type", "code"]
    }
  },
  get_hospital_code_payer_rates: {
    name: "get_hospital_code_payer_rates",
    title: "Get a hospital's payer plan rates for a code",
    description: "Every plan rate (per payer and plan, with price terms) one hospital files for a (code_type, code), cheapest average first. Pass revision_id (from list_hospitals) to answer for a past filing. NOT_FOUND when the hospital has no payer rates at all; an empty rates list when it has some but none for this code. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        hospital_id: { type: "string", description: "A hospital_id from list_hospitals." },
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        filter: priceTermsFilterSchema,
        revision_id: { type: "string", description: "Optional revision_id from list_hospitals; defaults to the hospital's latest revision." }
      },
      required: ["hospital_id", "code_type", "code"]
    }
  },
  list_code_payer_hospitals: {
    name: "list_code_payer_hospitals",
    title: "List one payer's rates for a code across hospitals",
    description: "One payer's rate for a (code_type, code) at each hospital, one row per hospital and billing class/methodology/setting, paginated, rolled up across the payer's plans there. Good for 'which hospital is cheapest for Aetna members'. Defaults/caps page_size at 500; includes total_count. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        payer_slug: { type: "string", description: "A payer_slug from list_code_payers, e.g. \"aetna\"." },
        filter: priceTermsFilterSchema,
        order_by: { type: "string", enum: [...PAYER_ORDERS], description: "Defaults to AVG_ASC (cheapest average first). STD_DEV_* orders by how widely the payer's rates vary at a hospital, COEFFICIENT_OF_VARIATION_* by that spread relative to the price level (comparable across hospitals); pair those with min_sample_count since thin filings have an artificially low spread. MEDIAN_PCT_*/AVG_PCT_* order by the percentage of billed charges of rows filed under the percent-of-total-billed-charges methodology (dollar-only figures last)." },
        state: STATE_SCHEMA,
        min_sample_count: { type: "integer", description: "Only hospitals whose figure has at least this many billing records (sample count lower bound). 0 keeps every hospital; negative is rejected." },
        page_size: { type: "integer" },
        page_token: { type: "string", description: "Opaque next_page_token from a previous response; only valid with the same request fields." }
      },
      required: ["code_type", "code", "payer_slug"]
    }
  },
  get_code_payer_price_distribution: {
    name: "get_code_payer_price_distribution",
    title: "Get one payer's price distribution for a code",
    description: "Distribution (min/p10/q1/median/q3/p90/max, std dev, histogram, nearest hospital per percentile) of one payer's rate for a (code_type, code) across hospitals, one figure per hospital; the payer-specific counterpart to get_code_provider_price_distribution. The filter must name every term the group_by grouping keeps, else INVALID_ARGUMENT. Pass plan_slug (from list_payer_plans) to distribute one plan's rates alone; MEDIAN is then only valid with PAYER_GROUP_BY_PER_COMBINATION. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        payer_slug: { type: "string", description: "A payer_slug from list_payers or list_code_payers, e.g. \"aetna\"." },
        group_by: payerGroupBySchema,
        filter: priceTermsFilterSchema,
        state: STATE_SCHEMA,
        bin_count: { type: "integer", description: "Histogram bars. Defaults to 16, max 200." },
        reference_price: { type: "number", description: "When positive, the response counts how many are priced strictly below it." },
        statistic: { type: "string", enum: [...PRICE_STATISTICS], description: "Which figure to distribute (default average)." },
        plan_slug: { type: "string", description: "Optional plan_slug from list_payer_plans: distribute that plan's rates alone (hospitals not filing the plan are left out). Empty means the payer as a whole." }
      },
      required: ["code_type", "code", "payer_slug"]
    }
  },
  get_code_payers_price_distribution: {
    name: "get_code_payers_price_distribution",
    title: "Compare payers' prices for a code",
    description: "Distribution of a code's price across payers, one figure per payer (how the payers compare), the third view beside get_code_provider_price_distribution (over hospitals) and get_code_payer_price_distribution (over one payer's hospitals). The filter must name every term the group_by grouping keeps, else INVALID_ARGUMENT. Each payer is reduced to one figure over its hospitals (average weighted by rate lines; MEDIAN is the median of the hospitals' averages; MIN/MAX the lowest/highest hospital row). Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        code_type: {
          type: "string",
          description: "Code system the billing code belongs to, e.g. APR-DRG, CDM, CPT, HCPCS, MS-DRG, RC."
        },
        code: { type: "string" },
        group_by: payerGroupBySchema,
        filter: priceTermsFilterSchema,
        state: STATE_SCHEMA,
        bin_count: { type: "integer", description: "Histogram bars. Defaults to 16, max 200." },
        reference_price: { type: "number", description: "When positive, the response counts how many are priced strictly below it." },
        statistic: { type: "string", enum: [...PRICE_STATISTICS], description: "Which figure to distribute (default average)." },
        min_hospital_count: { type: "integer", description: "Leave out payers filed by fewer hospitals than this (0 or 1: none). Negative is rejected." },
        include_class_breakdown: { type: "boolean", description: "Also return `facility` and `professional` (median price over payers and payer_count for each billing class, always both, for a facility-vs-professional comparison in one call). Only answered for a national request (no state, average statistic, min_hospital_count 0/1, a filter naming no methodology or setting); otherwise they are left unset." }
      },
      required: ["code_type", "code"]
    }
  },
  list_payers: {
    name: "list_payers",
    title: "List payers",
    description: "Every insurer (payer) in the snapshot, independent of any code, most hospitals first, with display_name, hospital_count, code_count and payer_rate_rows. About 70, so unpaginated. Use the payer_slug with get_payer, list_payer_plans, list_payer_hospitals and the code-level payer tools. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        min_hospital_count: { type: "integer", description: "Leave out payers filed by fewer hospitals than this, to drop the long tail. 0 (default) returns all." },
        state: STATE_SCHEMA
      },
      required: []
    }
  },
  get_payer: {
    name: "get_payer",
    title: "Get a payer",
    description: "One payer's header: display name and counts, plus its top codes (grouped like the provider RPCs; the filter may name only terms the grouping keeps) and the states it appears in. state narrows only the payer's counts: top_codes stay network-wide. NOT_FOUND when no hospital in the state files the payer. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        payer_slug: { type: "string", description: "A payer_slug from list_payers or list_code_payers, e.g. \"aetna\"." },
        group_by: payerGroupBySchema,
        filter: priceTermsFilterSchema,
        top_code_count: { type: "integer", description: "How many top codes to return. Defaults to 10, capped at 100." },
        state: STATE_SCHEMA
      },
      required: ["payer_slug"]
    }
  },
  list_payer_plans: {
    name: "list_payer_plans",
    title: "List a payer's plans",
    description: "The plans a payer is filed under, most hospitals first, paginated: plan_slug, plan name, hospital_count, code_count, payer_rate_rows and filed_rate_count. Use plan_slug with get_code_payer_price_distribution. Includes total_count. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        payer_slug: { type: "string", description: "A payer_slug from list_payers or list_code_payers, e.g. \"aetna\"." },
        min_hospital_count: { type: "integer", description: "Leave out plans filed by fewer hospitals than this." },
        state: STATE_SCHEMA,
        page_size: { type: "integer", description: "Defaults/caps at 500." },
        page_token: { type: "string", description: "Opaque next_page_token from a previous response; only valid with the same request fields." }
      },
      required: ["payer_slug"]
    }
  },
  list_hospital_plans: {
    name: "list_hospital_plans",
    title: "List the plans a hospital files rates under",
    description: "The payers and plans one hospital files negotiated rates under, across all its codes, most codes first, paginated, with code_count, payer_rate_rows and filed_rate_count. Includes total_count. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        hospital_id: { type: "string", description: "A hospital_id from list_hospitals." },
        payer_slug: { type: "string", description: "Optional: only this payer's plans." },
        min_code_count: { type: "integer", description: "Leave out plans with fewer codes than this." },
        page_size: { type: "integer", description: "Defaults/caps at 500." },
        page_token: { type: "string", description: "Opaque next_page_token from a previous response; only valid with the same request fields." }
      },
      required: ["hospital_id"]
    }
  },
  list_hospital_payers: {
    name: "list_hospital_payers",
    title: "List the payers a hospital files rates for",
    description: "A hospital's payers rolled up from its plans, most plans first: display_name, plan_count, payer_rate_rows and filed_rate_count. Unpaginated. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        hospital_id: { type: "string", description: "A hospital_id from list_hospitals." }
      },
      required: ["hospital_id"]
    }
  },
  list_payer_hospitals: {
    name: "list_payer_hospitals",
    title: "List the hospitals that file a payer",
    description: "The hospitals that file a payer across all codes, optionally in one state, paginated: plan_count, payer_rate_rows and filed_rate_count per hospital. Includes total_count. For one payer's rates for a specific code use list_code_payer_hospitals. Backed by the hospital-prices serving snapshot; fails with UNAVAILABLE until the server has opened one.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        payer_slug: { type: "string", description: "A payer_slug from list_payers or list_code_payers, e.g. \"aetna\"." },
        state: STATE_SCHEMA,
        order_by: { type: "string", enum: [...PAYER_HOSPITAL_ORDERS], description: "Defaults to PAYER_HOSPITAL_ORDER_RATE_ROWS_DESC." },
        query: { type: "string", description: "Optional case-insensitive hospital-name search." },
        page_size: { type: "integer", description: "Defaults/caps at 500." },
        page_token: { type: "string", description: "Opaque next_page_token from a previous response; only valid with the same request fields." }
      },
      required: ["payer_slug"]
    }
  },
  report_missing_data: {
    name: "report_missing_data",
    title: "Report missing or wrong data",
    description: "Use this when the user wants to tell the MedPrice AI team that data is missing or looks wrong: a hospital, code, payer or price they expected but the other tools did not return. Only call it after the user has explicitly agreed to send feedback: first show them what you would send and ask. Do not call it on your own initiative or just because a lookup came back empty. Describe the data gap only: never include names, contact details, health conditions, diagnoses, treatments or any other personal or health information about the user or anyone else. For a tool or capability that does not exist at all, use request_feature instead. Only the fields given here are sent, nothing else from the conversation. What you send is transmitted to and stored by MedPrice AI (the developer of this server) to improve its data and tools, as described in the medprice.ai privacy policy; it is not shown to other users. Each call files a separate report, so do not retry one that succeeded. Returns a confirmation with a reference.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: [...FEEDBACK_CATEGORIES],
          description: "What kind of gap: missing_hospital (a hospital not in list_hospitals), missing_code (a code no hospital or this hospital returns), missing_payer (an insurer or plan not listed), missing_price (the hospital and code exist but no price came back), wrong_data (a figure or detail looks incorrect), or other."
        },
        description: {
          type: "string",
          description: `What was expected and what came back, in a sentence or two, about the data only: no personal or health information. At most ${FEEDBACK_MAX_TEXT} characters.`
        },
        hospital_name: { type: "string", description: "Optional: the hospital the user asked about, as they named it." },
        hospital_id: { type: "string", description: "Optional: a hospital_id from list_hospitals, if the hospital was found." },
        code_type: { type: "string", description: "Optional: the code system, e.g. \"CPT\"." },
        code: { type: "string", description: "Optional: the billing code." },
        payer: { type: "string", description: "Optional: the insurer or plan, as a payer_slug or as the user named it." },
        state: { type: "string", description: "Optional: two-letter USPS state code." },
        tool_name: { type: "string", description: "Optional: the tool whose result was missing or wrong." }
      },
      required: ["category", "description"]
    }
  },
  request_feature: {
    name: "request_feature",
    title: "Request a new tool or feature",
    description: "Use this to ask the MedPrice AI team for a tool or feature these tools do not offer, written as a spec the developers can build from. It applies only when you could not answer the user's question with the available tools, or could answer it only with a workaround (many calls, or computing figures yourself): for example a lookup that doesn't exist, a filter or sort a tool lacks, or a figure no tool returns. In that case you may offer the user to send a feature request, and call this only after they have explicitly agreed: first show them what you would send. If a tool exists but returned nothing or wrong figures, use report_missing_data instead. Sending a request does not mean the feature will be built. Describe the need in general terms: never include the user's own words, names, contact details, health conditions, diagnoses, treatments or any other personal or health information about the user or anyone else. Only the fields given here are sent, nothing else from the conversation. What you send is transmitted to and stored by MedPrice AI (the developer of this server) to improve its data and tools, as described in the medprice.ai privacy policy; it is not shown to other users. Each call files a separate report, so do not retry one that succeeded. Returns a confirmation with a reference.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        use_case: {
          type: "string",
          description: `The kind of question the user was trying to answer, generalized so it describes the need, not the user or their situation, e.g. "compare the cash price of a knee MRI at every hospital within 30 miles of a ZIP code". At most ${FEEDBACK_MAX_TEXT} characters.`
        },
        missing_capability: {
          type: "string",
          description: `What the tools could not do, e.g. "no tool filters hospitals by distance from a point". At most ${FEEDBACK_MAX_TEXT} characters.`
        },
        tools_tried: {
          type: "array",
          items: { type: "string" },
          description: "Optional: the names of the tools you called while trying, in order, e.g. [\"list_hospitals\", \"list_code_provider_hospitals\"]. Tool names only, not their arguments or results."
        },
        workaround: {
          type: "string",
          description: `Optional: what you did yourself to answer anyway and what it cost, described as your own tool calls and computation, not the user's data (e.g. "paged through list_hospitals and computed distances myself"), or "none" if you could not answer. At most ${FEEDBACK_MAX_TEXT} characters.`
        },
        proposed_tool: {
          type: "object",
          description: "Optional: the tool you wish had existed, sketched the way you would want to call it.",
          properties: {
            name: { type: "string", description: "A snake_case tool name, e.g. \"list_hospitals_near\"." },
            inputs: { type: "string", description: "Its inputs, e.g. \"latitude, longitude, radius_miles, code_type, code\"." },
            outputs: { type: "string", description: "What it would return, e.g. \"hospitals sorted by distance, each with distance_miles and the code's median price\"." }
          }
        },
        priority: {
          type: "string",
          enum: [...FEATURE_PRIORITIES],
          description: "Optional: blocked (the question could not be answered at all), workaround (answered, but slowly or approximately) or nice_to_have."
        }
      },
      required: ["use_case", "missing_capability"]
    }
  },
  list_code_types: {
    name: "list_code_types",
    title: "List billing code types",
    description: "Returns every distinct code_type (e.g. CPT, MS-DRG) with catalogued cost data, along with each type's distinct code count and total hospital reports. Unpaginated. Use this to discover which code systems have data before drilling into list_codes.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {}
    },
    outputSchema: listCodeTypesOutputSchema
  },
  list_codes: {
    name: "list_codes",
    title: "List billing codes for a code type",
    description: "Returns every distinct code catalogued under a given code_type, paginated, with each code's raw chargemaster description and the number of hospitals reporting it. Use this to discover which codes exist under a code system (e.g. all CPT codes) before looking up prices with get_hospital_chargemaster_cost or list_hospital_code_costs. Pass query to text-search codes/descriptions instead of listing a whole code_type. Pass hospital_id to restrict results to codes that one hospital actually reports.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: "object",
      properties: {
        code_type: {
          type: "string",
          description: "Code system to list codes for, e.g. \"CPT\". From list_code_types. Required unless query is set; may be left empty when query is set, to search across code types (excluding hospital-specific CDM and LOCAL codes) - CodeSummary.code_type tells the hits apart in that case."
        },
        page_size: {
          type: "integer",
          description: "Maximum number of results to return. Defaults to 500, capped at 500."
        },
        page_token: {
          type: "string",
          description: "Opaque token from a previous list_codes response. Omit for the first page. Only valid with the same query/code_type/sort it was issued for."
        },
        sort: {
          type: "string",
          enum: [...CODE_SORTS],
          description: "Ordering for the returned codes. CODE_SORT_UNSPECIFIED (default) sorts code-alphabetical. CODE_SORT_HOSPITAL_COUNT_DESC sorts most-hospitals-reporting first, for pre-sorted 'top codes' pages. CODE_SORT_SAMPLE_COUNT_DESC sorts by largest network-wide pricing sample size first (sample_count_max, always network-wide regardless of hospital_id) - ranks by how many billing records actually back a code's pricing, rather than by how many hospitals merely report it. CODE_SORT_CODE_DESC is code-alphabetical, reverse order. CODE_SORT_RELEVANCE ranks best text match first (exact code, then code prefix, then description word-start, then description substring), ties broken by network-wide sample count descending, and is only meaningful - and the default - when query is set; without a query it behaves like CODE_SORT_SAMPLE_COUNT_DESC. CODE_SORT_HOSPITAL_COUNT_ASC / CODE_SORT_SAMPLE_COUNT_ASC surface rare codes (fewest hospitals / smallest network-wide sample first; zero counts sort last). CODE_SORT_MEDIAN_PRICE_DESC/ASC order by the network-wide median price (CodeSummary.median_price) and CODE_SORT_PRICE_SPREAD_DESC by the widest hospital-to-hospital spread (price_spread); codes with no price sort last in every price order. Price figures are network-wide even when hospital_id is set, and blend billing classes, methodologies and settings. Billing-class orders (upstream #2144, list_codes only): CODE_SORT_FACILITY_MEDIAN_PRICE_DESC/ASC and CODE_SORT_PROFESSIONAL_MEDIAN_PRICE_DESC/ASC rank by that class's median price; CODE_SORT_FACILITY_SHARE_DESC (mostly-facility codes first) / _ASC (mostly-professional first) rank by facility_share. Codes lacking the figure, or with fewer hospitals than min_class_hospital_count, sort last."
        },
        query: {
          type: "string",
          description: "Case-insensitive text search: matches the code as a prefix, and substrings of the raw and AI-generated descriptions. Descriptions are only searched for queries of 4+ characters; shorter queries match the code prefix only. When set, code_type may be left empty to search across code types."
        },
        min_class_hospital_count: {
          type: "integer",
          description: "Minimum hospitals behind a billing class's median for the class orders (facility/professional median price: that class; facility share: both classes). A code below it sorts last but is still listed. Without it a code one hospital files can top the share lists. Ignored by other sorts and with hospital_id; negative is INVALID_ARGUMENT."
        },
        hospital_id: {
          type: "string",
          description: "Optional hospital scoping (a hospital_id from list_hospitals): restricts results to codes that hospital actually reports on its latest revision, and makes sample_count_min/max/exact that hospital's own sample size for the code rather than the network-wide total. Unset (default) is network-wide. page_token is only valid with the same hospital_id it was issued for, same as query/code_type/sort."
        }
      },
      required: []
    },
    outputSchema: listCodesOutputSchema
  }
} as const

// Per SEP-1649 (MCP Server Card, github.com/modelcontextprotocol/experimental-ext-server-card).
// The card deliberately omits tools/resources/prompts/capabilities - per the
// spec this is a safety property, so a static manifest can't be mistaken for
// an access-control source of truth; clients still discover those live via
// tools/list etc. after connecting. Keep name/title/description/version in
// sync with server.json by hand - no import link between the two since
// tsconfig's rootDir is "src" and resolveJsonModule isn't enabled.
function buildServerCard() {
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: "io.github.medprice-ai/mcp-medprice-ai",
    title: "MedPrice AI",
    description: "Hosted MCP server exposing US hospital chargemaster cost data to AI assistants",
    version: "1.1",
    websiteUrl: "https://medprice.ai",
    repository: {
      url: "https://github.com/medprice-ai/mcp-medprice-ai",
      source: "github"
    },
    remotes: [
      {
        type: "streamable-http",
        url: "https://mcp.medprice.ai/mcp"
      }
    ]
  }
}

function createMcpServer(): Server {
  const server =
    new Server(
      {
        name:
          "mcp-medprice-ai",
        version:
          "0.0.1"
      },
      {
        capabilities: {
          tools: toolDefinitions as any
        }
      }
    )

  server.setRequestHandler(
    "tools/list",

    async () => ({
      tools: Object.values(toolDefinitions) as any
    })
  )

  server.setRequestHandler(
    "tools/call",
    toolErrorsAsResults(async (request) => {
      if (request.params.name === "get_hospital_chargemaster_cost") {
        const args = z.object({
          hospital_id: z.string(),
          code_type: z.string(),
          code: z.string(),
          methodologies: z.array(legacyMethodologyZod).optional(),
          revision_id: z.string().optional()
        }).parse(request.params.arguments)

        const methodologies = args.methodologies ?? []

        // No methodologies: the all-terms figure (GROUP_BY_ALL). Otherwise one
        // unfiltered GROUP_BY_METHODOLOGY call returns every methodology's row,
        // from which the requested ones are picked in request order.
        const response = await callProviderRpcRaw("get_hospital_chargemaster_cost", "GetHospitalProviderCodeCosts", {
          hospital_id: args.hospital_id,
          code_type: args.code_type,
          code: args.code,
          group_by: methodologies.length ? "GROUP_BY_METHODOLOGY" : "GROUP_BY_ALL",
          revision_id: args.revision_id ?? ""
        }, { hospital_id: args.hospital_id, code_type: args.code_type, code: args.code })

        return toolResult(toHospitalCostResult(response, methodologies))
      }

      if (request.params.name === "batch_get_hospital_chargemaster_cost") {
        const args = z.object({
          hospital_id: z.string(),
          codes: z.array(z.object({
            code_type: z.string(),
            code: z.string(),
            methodologies: z.array(legacyMethodologyZod).optional()
          })).min(1),
          revision_id: z.string().optional()
        }).parse(request.params.arguments)

        const response = await callProviderRpcRaw("batch_get_hospital_chargemaster_cost", "BatchGetHospitalProviderCodeCosts", {
          hospital_id: args.hospital_id,
          codes: args.codes.map((c) => ({ code_type: c.code_type, code: c.code })),
          group_by: batchGrouping(args.codes),
          revision_id: args.revision_id ?? ""
        }, { hospital_id: args.hospital_id, code_count: args.codes.length })

        return toolResult(toBatchHospitalCostResults(response, args.codes))
      }

      if (request.params.name === "list_hospitals") {
        const args = z.object({
          page_size: z.number().int().optional(),
          page_token: z.string().optional(),
          query: z.string().optional(),
          state: z.string().optional()
        }).parse(request.params.arguments)

        log("INFO", "grpc request", { tool: "list_hospitals" })
        const grpcStart = Date.now()

        let response: unknown
        try {
          response = await new Promise((resolve, reject) => {
            registryClient.ListHospitals(
              { page_size: args.page_size ?? 0, page_token: args.page_token ?? "", query: args.query ?? "", state: args.state ?? "" },
              (err: any, resp: any) => {
                if (err) reject(err)
                else resolve(resp)
              }
            )
          })
        } catch (err) {
          log("ERROR", "grpc request failed", { tool: "list_hospitals", duration_ms: Date.now() - grpcStart, error: String(err) })
          throw err
        }

        log("INFO", "grpc response", { tool: "list_hospitals", duration_ms: Date.now() - grpcStart })
        const structuredContent = stripSyntheticOneofs(response)

        return {
          structuredContent,
          content: [{
            type: "text",
            text: JSON.stringify(structuredContent, null, 2)
          }]
        }
      }

      if (request.params.name === "get_code_price_distribution") {
        const args = z.object({
          code_type: z.string(),
          code: z.string(),
          methodology: legacyMethodologyZod.optional(),
          min_sample_count: z.number().int().optional(),
          bin_count: z.number().int().optional(),
          reference_price: z.number().optional(),
          statistic: z.enum([
            "PRICE_STATISTIC_UNSPECIFIED",
            "PRICE_STATISTIC_AVERAGE",
            "PRICE_STATISTIC_MEDIAN",
            "PRICE_STATISTIC_MIN",
            "PRICE_STATISTIC_MAX"
          ]).optional()
        }).parse(request.params.arguments)

        const response = await callProviderRpcRaw("get_code_price_distribution", "GetCodeProviderPriceDistribution", {
          code_type: args.code_type,
          code: args.code,
          ...legacyGrouping(args.methodology),
          min_sample_count: args.min_sample_count ?? 0,
          bin_count: args.bin_count ?? 0,
          reference_price: args.reference_price ?? 0,
          statistic: args.statistic ?? "PRICE_STATISTIC_UNSPECIFIED"
        }, { code_type: args.code_type, code: args.code })

        return toolResult(toCodePriceDistributionResponse(response))
      }

      if (request.params.name === "list_hospital_code_costs") {
        const args = z.object({
          code_type: z.string(),
          code: z.string(),
          methodology: legacyMethodologyZod.optional(),
          page_size: z.number().int().optional(),
          page_token: z.string().optional(),
          min_sample_count: z.number().int().optional(),
          query: z.string().optional(),
          order_by: z.enum([
            "HOSPITAL_COST_ORDER_UNSPECIFIED",
            "HOSPITAL_COST_ORDER_HOSPITAL_ID",
            "HOSPITAL_COST_ORDER_RELEVANCE",
            "HOSPITAL_COST_ORDER_SAMPLE_COUNT_DESC",
            "HOSPITAL_COST_ORDER_SAMPLE_COUNT_ASC",
            "HOSPITAL_COST_ORDER_AVG_ASC",
            "HOSPITAL_COST_ORDER_AVG_DESC",
            "HOSPITAL_COST_ORDER_MEDIAN_ASC",
            "HOSPITAL_COST_ORDER_MEDIAN_DESC",
            "HOSPITAL_COST_ORDER_MIN_ASC",
            "HOSPITAL_COST_ORDER_MIN_DESC",
            "HOSPITAL_COST_ORDER_MAX_ASC",
            "HOSPITAL_COST_ORDER_MAX_DESC",
            "HOSPITAL_COST_ORDER_STD_DEV_ASC",
            "HOSPITAL_COST_ORDER_STD_DEV_DESC",
            "HOSPITAL_COST_ORDER_COEFFICIENT_OF_VARIATION_ASC",
            "HOSPITAL_COST_ORDER_COEFFICIENT_OF_VARIATION_DESC"
          ]).optional()
        }).parse(request.params.arguments)

        const response = await callProviderRpcRaw("list_hospital_code_costs", "ListCodeProviderHospitals", {
          code_type: args.code_type,
          code: args.code,
          ...legacyGrouping(args.methodology),
          order_by: toProviderOrderBy(args.order_by ?? "HOSPITAL_COST_ORDER_UNSPECIFIED"),
          page_size: args.page_size ?? 0,
          page_token: args.page_token ?? "",
          min_sample_count: args.min_sample_count ?? 0,
          query: args.query ?? ""
        }, { code_type: args.code_type, code: args.code })

        return toolResult(toListHospitalCodeCostsResponse(response, args.methodology))
      }

      if (request.params.name === "get_hospital_provider_code_costs") {
        const args = z.object({
          hospital_id: z.string(),
          code_type: z.string(),
          code: z.string(),
          filter: priceTermsFilterZod,
          group_by: groupByZod,
          revision_id: z.string().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("get_hospital_provider_code_costs", "GetHospitalProviderCodeCosts", {
          hospital_id: args.hospital_id,
          code_type: args.code_type,
          code: args.code,
          filter: toPriceTermsFilter(args.filter),
          group_by: args.group_by ?? "GROUP_BY_PER_COMBINATION",
          revision_id: args.revision_id ?? ""
        }, { hospital_id: args.hospital_id, code_type: args.code_type, code: args.code })
      }

      if (request.params.name === "batch_get_hospital_provider_code_costs") {
        const args = z.object({
          hospital_id: z.string(),
          codes: z.array(z.object({ code_type: z.string(), code: z.string() })).min(1),
          filter: priceTermsFilterZod,
          group_by: groupByZod,
          revision_id: z.string().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("batch_get_hospital_provider_code_costs", "BatchGetHospitalProviderCodeCosts", {
          hospital_id: args.hospital_id,
          codes: args.codes,
          filter: toPriceTermsFilter(args.filter),
          group_by: args.group_by ?? "GROUP_BY_PER_COMBINATION",
          revision_id: args.revision_id ?? ""
        }, { hospital_id: args.hospital_id, code_count: args.codes.length })
      }

      if (request.params.name === "list_hospital_provider_codes") {
        const args = z.object({
          hospital_id: z.string(),
          code_type: z.string().optional(),
          query: z.string().optional(),
          sort: z.enum(CODE_SORTS).optional(),
          page_size: z.number().int().optional(),
          page_token: z.string().optional(),
          revision_id: z.string().optional()
        }).refine(a => a.code_type || a.query, {
          message: "code_type is required unless query is set"
        }).parse(request.params.arguments)

        return callProviderRpc("list_hospital_provider_codes", "ListHospitalProviderCodes", {
          hospital_id: args.hospital_id,
          code_type: args.code_type ?? "",
          query: args.query ?? "",
          sort: args.sort ?? "CODE_SORT_UNSPECIFIED",
          page_size: args.page_size ?? 0,
          page_token: args.page_token ?? "",
          revision_id: args.revision_id ?? ""
        }, { hospital_id: args.hospital_id })
      }

      if (request.params.name === "list_code_provider_hospitals") {
        const args = z.object({
          code_type: z.string(),
          code: z.string(),
          filter: priceTermsFilterZod,
          order_by: z.enum(PROVIDER_ORDERS).optional(),
          page_size: z.number().int().optional(),
          page_token: z.string().optional(),
          group_by: groupByZod,
          min_sample_count: z.number().int().optional(),
          query: z.string().optional(),
          state: z.string().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("list_code_provider_hospitals", "ListCodeProviderHospitals", {
          code_type: args.code_type,
          code: args.code,
          filter: toPriceTermsFilter(args.filter),
          order_by: args.order_by ?? "HOSPITAL_PROVIDER_CODE_COST_ORDER_UNSPECIFIED",
          page_size: args.page_size ?? 0,
          page_token: args.page_token ?? "",
          group_by: args.group_by ?? "GROUP_BY_PER_COMBINATION",
          min_sample_count: args.min_sample_count ?? 0,
          query: args.query ?? "",
          state: args.state ?? ""
        }, { code_type: args.code_type, code: args.code })
      }

      if (request.params.name === "get_code_provider_price_distribution") {
        const args = z.object({
          code_type: z.string(),
          code: z.string(),
          filter: priceTermsFilterZod,
          group_by: groupByZod,
          min_sample_count: z.number().int().optional(),
          bin_count: z.number().int().optional(),
          reference_price: z.number().optional(),
          statistic: z.enum(PRICE_STATISTICS).optional(),
          state: z.string().optional(),
          include_class_breakdown: z.boolean().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("get_code_provider_price_distribution", "GetCodeProviderPriceDistribution", {
          code_type: args.code_type,
          code: args.code,
          filter: toPriceTermsFilter(args.filter),
          group_by: args.group_by ?? "GROUP_BY_PER_COMBINATION",
          min_sample_count: args.min_sample_count ?? 0,
          bin_count: args.bin_count ?? 0,
          reference_price: args.reference_price ?? 0,
          statistic: args.statistic ?? "PRICE_STATISTIC_UNSPECIFIED",
          state: args.state ?? "",
          include_class_breakdown: args.include_class_breakdown ?? false
        }, { code_type: args.code_type, code: args.code })
      }

      if (request.params.name === "get_code_provider_terms_summary") {
        const args = z.object({
          code_type: z.string(),
          code: z.string(),
          group_by: groupByZod,
          min_sample_count: z.number().int().optional(),
          state: z.string().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("get_code_provider_terms_summary", "GetCodeProviderTermsSummary", {
          code_type: args.code_type,
          code: args.code,
          group_by: args.group_by ?? "GROUP_BY_PER_COMBINATION",
          min_sample_count: args.min_sample_count ?? 0,
          state: args.state ?? ""
        }, { code_type: args.code_type, code: args.code })
      }

      if (request.params.name === "get_hospital_provider_code_cost_history") {
        const args = z.object({
          hospital_id: z.string(), code_type: z.string(), code: z.string(),
          filter: priceTermsFilterZod, group_by: groupByZod
        }).parse(request.params.arguments)

        return callProviderRpc("get_hospital_provider_code_cost_history", "GetHospitalProviderCodeCostHistory", {
          hospital_id: args.hospital_id,
          code_type: args.code_type,
          code: args.code,
          filter: toPriceTermsFilter(args.filter),
          group_by: args.group_by ?? "GROUP_BY_PER_COMBINATION"
        }, { hospital_id: args.hospital_id, code_type: args.code_type, code: args.code })
      }

      if (request.params.name === "batch_get_hospital_provider_code_cost_history") {
        const args = z.object({
          hospital_id: z.string(),
          codes: z.array(z.object({ code_type: z.string(), code: z.string() })).min(1),
          filter: priceTermsFilterZod,
          group_by: groupByZod
        }).parse(request.params.arguments)

        return callProviderRpc("batch_get_hospital_provider_code_cost_history", "BatchGetHospitalProviderCodeCostHistory", {
          hospital_id: args.hospital_id,
          codes: args.codes,
          filter: toPriceTermsFilter(args.filter),
          group_by: args.group_by ?? "GROUP_BY_PER_COMBINATION"
        }, { hospital_id: args.hospital_id, code_count: args.codes.length })
      }

      if (request.params.name === "get_code_provider_state_price_summary") {
        const args = z.object({
          code_type: z.string(), code: z.string(),
          filter: priceTermsFilterZod, group_by: groupByZod,
          min_sample_count: z.number().int().optional(),
          statistic: z.enum(PRICE_STATISTICS).optional()
        }).parse(request.params.arguments)

        return callProviderRpc("get_code_provider_state_price_summary", "GetCodeProviderStatePriceSummary", {
          code_type: args.code_type,
          code: args.code,
          filter: toPriceTermsFilter(args.filter),
          group_by: args.group_by ?? "GROUP_BY_PER_COMBINATION",
          min_sample_count: args.min_sample_count ?? 0,
          statistic: args.statistic ?? "PRICE_STATISTIC_UNSPECIFIED"
        }, { code_type: args.code_type, code: args.code })
      }

      if (request.params.name === "get_hospital_code_payer_rate_history") {
        const args = z.object({
          hospital_id: z.string(), code_type: z.string(), code: z.string(),
          filter: priceTermsFilterZod
        }).parse(request.params.arguments)

        return callProviderRpc("get_hospital_code_payer_rate_history", "GetHospitalCodePayerRateHistory", {
          hospital_id: args.hospital_id,
          code_type: args.code_type,
          code: args.code,
          filter: toPriceTermsFilter(args.filter)
        }, { hospital_id: args.hospital_id, code_type: args.code_type, code: args.code }, payerClient)
      }

      if (request.params.name === "get_code_payer_state_price_summary") {
        const args = z.object({
          code_type: z.string(), code: z.string(), payer_slug: z.string().optional(),
          group_by: payerGroupByZod, filter: priceTermsFilterZod,
          statistic: z.enum(PRICE_STATISTICS).optional(), min_hospital_count: z.number().int().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("get_code_payer_state_price_summary", "GetCodePayerStatePriceSummary", {
          code_type: args.code_type,
          code: args.code,
          payer_slug: args.payer_slug ?? "",
          group_by: args.group_by ?? "PAYER_GROUP_BY_PER_COMBINATION",
          filter: toPriceTermsFilter(args.filter),
          statistic: args.statistic ?? "PRICE_STATISTIC_UNSPECIFIED",
          min_hospital_count: args.min_hospital_count ?? 0
        }, { code_type: args.code_type, code: args.code }, payerClient)
      }

      if (request.params.name === "list_code_payers") {
        const args = z.object({
          code_type: z.string(),
          code: z.string(),
          filter: priceTermsFilterZod,
          state: z.string().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("list_code_payers", "ListCodePayers", {
          code_type: args.code_type,
          code: args.code,
          filter: toPriceTermsFilter(args.filter),
          state: args.state ?? ""
        }, { code_type: args.code_type, code: args.code }, payerClient)
      }

      if (request.params.name === "get_hospital_code_payer_rates") {
        const args = z.object({
          hospital_id: z.string(),
          code_type: z.string(),
          code: z.string(),
          filter: priceTermsFilterZod,
          revision_id: z.string().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("get_hospital_code_payer_rates", "GetHospitalCodePayerRates", {
          hospital_id: args.hospital_id,
          code_type: args.code_type,
          code: args.code,
          filter: toPriceTermsFilter(args.filter),
          revision_id: args.revision_id ?? ""
        }, { hospital_id: args.hospital_id, code_type: args.code_type, code: args.code }, payerClient)
      }

      if (request.params.name === "list_code_payer_hospitals") {
        const args = z.object({
          code_type: z.string(),
          code: z.string(),
          payer_slug: z.string(),
          filter: priceTermsFilterZod,
          order_by: z.enum(PAYER_ORDERS).optional(),
          page_size: z.number().int().optional(),
          page_token: z.string().optional(),
          state: z.string().optional(),
          min_sample_count: z.number().int().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("list_code_payer_hospitals", "ListCodePayerHospitals", {
          code_type: args.code_type,
          code: args.code,
          payer_slug: args.payer_slug,
          filter: toPriceTermsFilter(args.filter),
          order_by: args.order_by ?? "HOSPITAL_PAYER_RATE_ORDER_UNSPECIFIED",
          page_size: args.page_size ?? 0,
          page_token: args.page_token ?? "",
          state: args.state ?? "",
          min_sample_count: args.min_sample_count ?? 0
        }, { code_type: args.code_type, code: args.code, payer_slug: args.payer_slug }, payerClient)
      }

      if (request.params.name === "get_code_payer_price_distribution") {
        const args = z.object({
          code_type: z.string(), code: z.string(), payer_slug: z.string(),
          group_by: payerGroupByZod, filter: priceTermsFilterZod, state: z.string().optional(),
          bin_count: z.number().int().optional(), reference_price: z.number().optional(),
          statistic: z.enum(PRICE_STATISTICS).optional(), plan_slug: z.string().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("get_code_payer_price_distribution", "GetCodePayerPriceDistribution", {
          code_type: args.code_type,
          code: args.code,
          payer_slug: args.payer_slug,
          group_by: args.group_by ?? "PAYER_GROUP_BY_PER_COMBINATION",
          filter: toPriceTermsFilter(args.filter),
          state: args.state ?? "",
          bin_count: args.bin_count ?? 0,
          reference_price: args.reference_price ?? 0,
          statistic: args.statistic ?? "PRICE_STATISTIC_UNSPECIFIED",
          plan_slug: args.plan_slug ?? ""
        }, { code_type: args.code_type, code: args.code, payer_slug: args.payer_slug }, payerClient)
      }

      if (request.params.name === "get_code_payers_price_distribution") {
        const args = z.object({
          code_type: z.string(), code: z.string(),
          group_by: payerGroupByZod, filter: priceTermsFilterZod, state: z.string().optional(),
          bin_count: z.number().int().optional(), reference_price: z.number().optional(),
          statistic: z.enum(PRICE_STATISTICS).optional(), min_hospital_count: z.number().int().optional(),
          include_class_breakdown: z.boolean().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("get_code_payers_price_distribution", "GetCodePayersPriceDistribution", {
          code_type: args.code_type,
          code: args.code,
          group_by: args.group_by ?? "PAYER_GROUP_BY_PER_COMBINATION",
          filter: toPriceTermsFilter(args.filter),
          state: args.state ?? "",
          bin_count: args.bin_count ?? 0,
          reference_price: args.reference_price ?? 0,
          statistic: args.statistic ?? "PRICE_STATISTIC_UNSPECIFIED",
          min_hospital_count: args.min_hospital_count ?? 0,
          include_class_breakdown: args.include_class_breakdown ?? false
        }, { code_type: args.code_type, code: args.code }, payerClient)
      }

      if (request.params.name === "list_payers") {
        const args = z.object({
          min_hospital_count: z.number().int().optional(), state: z.string().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("list_payers", "ListPayers", {
          min_hospital_count: args.min_hospital_count ?? 0,
          state: args.state ?? ""
        }, {}, payerClient)
      }

      if (request.params.name === "get_payer") {
        const args = z.object({
          payer_slug: z.string(), group_by: payerGroupByZod, filter: priceTermsFilterZod,
          top_code_count: z.number().int().optional(), state: z.string().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("get_payer", "GetPayer", {
          payer_slug: args.payer_slug,
          group_by: args.group_by ?? "PAYER_GROUP_BY_PER_COMBINATION",
          filter: toPriceTermsFilter(args.filter),
          top_code_count: args.top_code_count ?? 0,
          state: args.state ?? ""
        }, { payer_slug: args.payer_slug }, payerClient)
      }

      if (request.params.name === "list_payer_plans") {
        const args = z.object({
          payer_slug: z.string(), min_hospital_count: z.number().int().optional(),
          state: z.string().optional(), page_size: z.number().int().optional(), page_token: z.string().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("list_payer_plans", "ListPayerPlans", {
          payer_slug: args.payer_slug,
          min_hospital_count: args.min_hospital_count ?? 0,
          state: args.state ?? "",
          page_size: args.page_size ?? 0,
          page_token: args.page_token ?? ""
        }, { payer_slug: args.payer_slug }, payerClient)
      }

      if (request.params.name === "list_hospital_plans") {
        const args = z.object({
          hospital_id: z.string(), payer_slug: z.string().optional(), min_code_count: z.number().int().optional(),
          page_size: z.number().int().optional(), page_token: z.string().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("list_hospital_plans", "ListHospitalPlans", {
          hospital_id: args.hospital_id,
          payer_slug: args.payer_slug ?? "",
          min_code_count: args.min_code_count ?? 0,
          page_size: args.page_size ?? 0,
          page_token: args.page_token ?? ""
        }, { hospital_id: args.hospital_id }, payerClient)
      }

      if (request.params.name === "list_hospital_payers") {
        const args = z.object({
          hospital_id: z.string()
        }).parse(request.params.arguments)

        return callProviderRpc("list_hospital_payers", "ListHospitalPayers", {
          hospital_id: args.hospital_id
        }, { hospital_id: args.hospital_id }, payerClient)
      }

      if (request.params.name === "list_payer_hospitals") {
        const args = z.object({
          payer_slug: z.string(), state: z.string().optional(), order_by: z.enum(PAYER_HOSPITAL_ORDERS).optional(),
          query: z.string().optional(), page_size: z.number().int().optional(), page_token: z.string().optional()
        }).parse(request.params.arguments)

        return callProviderRpc("list_payer_hospitals", "ListPayerHospitals", {
          payer_slug: args.payer_slug,
          state: args.state ?? "",
          order_by: args.order_by ?? "PAYER_HOSPITAL_ORDER_UNSPECIFIED",
          query: args.query ?? "",
          page_size: args.page_size ?? 0,
          page_token: args.page_token ?? ""
        }, { payer_slug: args.payer_slug }, payerClient)
      }

      if (request.params.name === "list_code_types") {
        log("INFO", "grpc request", { tool: "list_code_types" })
        const grpcStart = Date.now()

        let response: unknown
        try {
          response = await new Promise((resolve, reject) => {
            client.ListCodeTypes(
              {},
              (err: any, resp: any) => {
                if (err) reject(err)
                else resolve(resp)
              }
            )
          })
        } catch (err) {
          log("ERROR", "grpc request failed", { tool: "list_code_types", duration_ms: Date.now() - grpcStart, error: String(err) })
          throw err
        }

        log("INFO", "grpc response", { tool: "list_code_types", duration_ms: Date.now() - grpcStart })
        const structuredContent = stripSyntheticOneofs(response)

        return {
          structuredContent,
          content: [{
            type: "text",
            text: JSON.stringify(structuredContent, null, 2)
          }]
        }
      }

      if (request.params.name === "list_codes") {
        const args = z.object({
          code_type: z.string().optional(),
          page_size: z.number().int().optional(),
          page_token: z.string().optional(),
          sort: z.enum(CODE_SORTS).optional(),
          query: z.string().optional(),
          hospital_id: z.string().optional(),
          min_class_hospital_count: z.number().int().optional()
        }).parse(request.params.arguments)

        // The backend answers this case with INVALID_ARGUMENT, but in production
        // it reaches us as a bare "13 INTERNAL: Received RST_STREAM", which tells
        // an agent nothing. Agents often call list_codes with no arguments to
        // browse, so say what to pass instead.
        if (!args.code_type?.trim() && !args.query?.trim()) {
          throw new Error("list_codes needs code_type or query: pass a code_type from list_code_types (e.g. \"CPT\") to list that code system, or a query to search codes and descriptions across all code types.")
        }

        log("INFO", "grpc request", { tool: "list_codes", code_type: args.code_type ?? "", query: args.query ?? "" })
        const grpcStart = Date.now()

        let response: unknown
        try {
          response = await new Promise((resolve, reject) => {
            client.ListCodes(
              { code_type: args.code_type ?? "", page_size: args.page_size ?? 0, page_token: args.page_token ?? "", sort: args.sort ?? "CODE_SORT_UNSPECIFIED", query: args.query ?? "", hospital_id: args.hospital_id ?? "", min_class_hospital_count: args.min_class_hospital_count ?? 0 },
              (err: any, resp: any) => {
                if (err) reject(err)
                else resolve(resp)
              }
            )
          })
        } catch (err) {
          log("ERROR", "grpc request failed", { tool: "list_codes", code_type: args.code_type ?? "", query: args.query ?? "", duration_ms: Date.now() - grpcStart, error: String(err) })
          throw err
        }

        log("INFO", "grpc response", { tool: "list_codes", code_type: args.code_type ?? "", query: args.query ?? "", duration_ms: Date.now() - grpcStart })
        const structuredContent = stripSyntheticOneofs(response)

        return {
          structuredContent,
          content: [{
            type: "text",
            text: JSON.stringify(structuredContent, null, 2)
          }]
        }
      }

      if (request.params.name === "report_missing_data") {
        const field = z.string().trim().max(FEEDBACK_MAX_FIELD).optional()
        const args = z.object({
          category: z.enum(FEEDBACK_CATEGORIES),
          description: z.string().trim().min(1).max(FEEDBACK_MAX_TEXT),
          hospital_name: field,
          hospital_id: field,
          code_type: field,
          code: field,
          payer: field,
          state: field,
          tool_name: field
        }).parse(request.params.arguments)

        // No feedback store upstream yet: the report is one structured log
        // line, found in Cloud Logging with jsonPayload.message="user feedback".
        const feedback_id = randomUUID()
        log("INFO", "user feedback", { tool: "report_missing_data", feedback_id, ...args })

        return {
          content: [{
            type: "text",
            text: `Feedback sent to the MedPrice AI team (reference ${feedback_id}). Thank you.`
          }]
        }
      }

      if (request.params.name === "request_feature") {
        const text = z.string().trim().max(FEEDBACK_MAX_TEXT)
        const field = z.string().trim().max(FEEDBACK_MAX_FIELD)
        const args = z.object({
          use_case: text.min(1),
          missing_capability: text.min(1),
          tools_tried: z.array(field).max(50).optional(),
          workaround: text.optional(),
          proposed_tool: z.object({
            name: field.optional(),
            inputs: text.optional(),
            outputs: text.optional()
          }).optional(),
          priority: z.enum(FEATURE_PRIORITIES).optional()
        }).parse(request.params.arguments)

        // Same as report_missing_data: one structured log line, found in Cloud
        // Logging with jsonPayload.message="feature request".
        const feedback_id = randomUUID()
        log("INFO", "feature request", { tool: "request_feature", feedback_id, ...args })

        return {
          content: [{
            type: "text",
            text: `Feature request sent to the MedPrice AI team (reference ${feedback_id}). Thank you.`
          }]
        }
      }

      throw new UnknownToolError(`unknown tool: ${request.params.name}`)
    }))

  return server
}



async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString()
}

async function main() {
  if (process.env.TRANSPORT === "http") {
    const port = parseInt(process.env.PORT ?? "3000")

    // Serves both legacy (2025-and-earlier) and modern (2026-07-28+) protocol
    // revisions from the same factory - a fresh Server per exchange either
    // way, so this stays stateless. The legacy leg alone (bare Server +
    // a Node HTTP transport) only ever speaks SUPPORTED_PROTOCOL_VERSIONS'
    // legacy set; createMcpHandler is what adds the modern leg on top.
    const mcpHandler = createMcpHandler(() => createMcpServer(), {
      onerror: (err) => log("ERROR", "MCP transport error", { error: String(err) })
    })
    const handleMcpRequest = toNodeHandler(mcpHandler)

    const httpServer = http.createServer(async (req, res) => {
      if (req.url === "/mcp") {
        if (req.method !== "POST") {
          // Stateless mode has no sessions, so it can't support the GET/SSE
          // stream or DELETE session-termination the spec otherwise allows.
          res.writeHead(405, { "Content-Type": "application/json", "Allow": "POST" })
          res.end(JSON.stringify({ error: "Method not allowed: this server is stateless and only supports POST" }))
          return
        }

        try {
          const rawBody = await readRequestBody(req)

          let parsedBody: unknown
          try {
            parsedBody = rawBody.length ? JSON.parse(rawBody) : undefined
          } catch {
            // Malformed JSON - fall through with no parsed body so the
            // modern handler produces its own parse-error response, same as
            // if we hadn't intercepted the request at all.
            parsedBody = undefined
          }

          const { body, downgraded } = downgradeLegacyEnvelope(parsedBody)
          if (downgraded) {
            log("INFO", "stripped modern _meta envelope naming a legacy protocol version, serving as legacy (#43)")
          }

          await handleMcpRequest(req, res, body)
        } catch (err) {
          log("ERROR", "MCP request error", { error: String(err) })
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" })
            res.end(JSON.stringify({ error: String(err) }))
          }
        }
      } else if (req.url === "/.well-known/openai-apps-challenge") {
        res.writeHead(200, { "Content-Type": "text/plain" })
        res.end("RrHoI1-vNFS7iMcvXReVWdPygAr062ALBT3dONbZy1k")
      } else if (
        // "/.well-known/mcp/server-card.json" is what agent-discovery
        // scanners (e.g. isitagentready.com) check today; "/mcp/server-card"
        // is SEP-1649's actual recommended location, <streamable-http-url>/server-card.
        // Serve both with the same content until scanners catch up.
        req.url === "/.well-known/mcp/server-card.json" ||
        req.url === "/mcp/server-card"
      ) {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify(buildServerCard()))
      } else {
        res.writeHead(404)
        res.end()
      }
    })

    httpServer.listen(port, () => {
      log("INFO", `HTTP server listening on port ${port}`, { grpc_host: grpcHost })
    })
  } else {
    try {
      await createMcpServer().connect(new StdioServerTransport())
      log("INFO", "MCP server connected via stdio", { grpc_host: grpcHost })
    } catch (err) {
      log("ERROR", "FATAL: MCP server failed to connect", { error: String(err) })
      process.exit(1)
    }
  }
}

main()
