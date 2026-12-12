"use strict";

class MewsCatalogError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.name = "MewsCatalogError";
    this.code = code;
    this.status = status;
  }
}

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_RECORDS = PAGE_SIZE * MAX_PAGES;

function safeNames(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.entries(value)
    .filter(([locale, name]) => /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(locale) &&
      typeof name === "string" && name.trim() && name.length <= 160)
    .slice(0, 20);
  return Object.fromEntries(entries);
}

function requireId(value, label) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,160}$/.test(value)) {
    throw new MewsCatalogError("INVALID_CATALOG_CONFIGURATION", label + " is invalid.", 400);
  }
  return value;
}

function createMewsCatalogDiscovery({ client, maxPages = MAX_PAGES, pageSize = PAGE_SIZE } = {}) {
  if (!client || typeof client.request !== "function" ||
      !Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES ||
      !Number.isInteger(pageSize) || pageSize < 1 || pageSize > PAGE_SIZE) {
    throw new MewsCatalogError("INVALID_CATALOG_CONFIGURATION", "Mews catalog discovery configuration is invalid.", 500);
  }

  async function collect(credentials, resource, operation, field, basePayload = {}) {
    const records = [];
    const seenCursors = new Set();
    let cursor;
    for (let page = 0; page < maxPages; page += 1) {
      const limitation = { Count: pageSize };
      if (cursor) limitation.Cursor = cursor;
      const result = await client.request(resource, operation, credentials, {
        ...basePayload,
        Limitation: limitation,
      });
      const rows = result && result[field];
      if (!Array.isArray(rows) || rows.length > pageSize) {
        throw new MewsCatalogError("INVALID_CATALOG_RESPONSE", "Mews returned an invalid catalog page.");
      }
      records.push(...rows);
      if (records.length > MAX_RECORDS) {
        throw new MewsCatalogError("CATALOG_LIMIT_EXCEEDED", "Mews catalog exceeds the supported discovery limit.", 413);
      }
      const next = result.Cursor;
      if (next === undefined || next === null || next === "") return records;
      if (typeof next !== "string" || next.length > 512 || seenCursors.has(next)) {
        throw new MewsCatalogError("INVALID_CATALOG_CURSOR", "Mews returned an invalid or repeated catalog cursor.");
      }
      seenCursors.add(next);
      cursor = next;
    }
    throw new MewsCatalogError("CATALOG_PAGINATION_LIMIT", "Mews catalog discovery reached its safe pagination limit.", 413);
  }

  async function discover(credentials, { serviceId } = {}) {
    // Validate caller-supplied identifiers before making any provider request.
    const selectedId = serviceId === undefined || serviceId === null || serviceId === ""
      ? null : requireId(serviceId, "Mews service ID");
    const servicesRaw = await collect(credentials, "services", "getAll", "Services", {
      ServiceType: "Bookable",
    });
    const services = servicesRaw
      .filter(item => item && item.IsActive === true && item.Data?.Discriminator === "Bookable" &&
        typeof item.Id === "string" && item.Id.length <= 160)
      .map(item => ({
        id: item.Id,
        isActive: true,
        names: safeNames(item.Names),
        timeUnitPeriod: ["Day", "Month", "Hour"].includes(item.Data?.Value?.TimeUnitPeriod)
          ? item.Data.Value.TimeUnitPeriod : null,
      }));

    if (selectedId === null) {
      return { services, selectedService: null, resourceCategories: [], rates: [], ageCategories: [] };
    }
    const selectedService = services.find(item => item.id === selectedId);
    if (!selectedService) {
      throw new MewsCatalogError("MEWS_BOOKABLE_SERVICE_NOT_FOUND", "The selected Mews service is not active or is not a bookable service.", 404);
    }

    const filter = { ServiceIds: [selectedId] };
    const [categoriesRaw, ratesRaw, agesRaw] = await Promise.all([
      collect(credentials, "resourceCategories", "getAll", "ResourceCategories", {
        ...filter, ActivityStates: ["Active"],
      }),
      collect(credentials, "rates", "getAll", "Rates", {
        ...filter, ActivityStates: ["Active"], Extent: { Rates: true, AvailabilityBlockAssignments: false },
      }),
      collect(credentials, "ageCategories", "getAll", "AgeCategories", {
        ...filter, ActivityStates: ["Active"],
      }),
    ]);

    const resourceCategories = categoriesRaw
      .filter(item => item && item.IsActive === true && item.ServiceId === selectedId &&
        typeof item.Id === "string" && item.Id.length <= 160)
      .map(item => ({
        id: item.Id,
        type: typeof item.Type === "string" ? item.Type : null,
        names: safeNames(item.Names),
        capacity: Number.isInteger(item.Capacity) && item.Capacity > 0 ? item.Capacity : null,
        extraCapacity: Number.isInteger(item.ExtraCapacity) && item.ExtraCapacity >= 0 ? item.ExtraCapacity : null,
      }));

    const rates = ratesRaw
      .filter(item => item && item.IsActive === true && item.IsEnabled === true &&
        item.ServiceId === selectedId && typeof item.Id === "string" && item.Id.length <= 160)
      .map(item => ({
        id: item.Id,
        names: safeNames(item.Names),
        isPublic: item.IsPublic === true,
        isDefault: item.IsDefault === true,
        type: typeof item.Type === "string" ? item.Type : null,
      }));

    const ageCategories = agesRaw
      .filter(item => item && item.IsActive === true && item.ServiceId === selectedId &&
        typeof item.Id === "string" && item.Id.length <= 160)
      .map(item => ({
        id: item.Id,
        names: safeNames(item.Names),
        classification: ["Adult", "Child"].includes(item.Classification) ? item.Classification : null,
        minimumAge: Number.isInteger(item.MinimalAge) ? item.MinimalAge : null,
        maximumAge: Number.isInteger(item.MaximalAge) ? item.MaximalAge : null,
      }));

    return { services, selectedService, resourceCategories, rates, ageCategories };
  }

  return Object.freeze({ discover });
}

module.exports = { MewsCatalogError, createMewsCatalogDiscovery };
