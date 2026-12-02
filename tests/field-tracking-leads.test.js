const assert = require("node:assert/strict");
const { test } = require("node:test");

const pool = require("../src/config/db");
const { createLead, updateLead } = require("../src/services/field-tracking.service");

const photoUploadId = "11111111-1111-4111-8111-111111111111";

async function createLeadWithMockedDatabase(body) {
  const originalQuery = pool.query;
  const originalConnect = pool.connect;
  const clientQueries = [];

  pool.query = async () => ({ rows: [{ id: 8, employee_name: "Test Employee" }] });
  pool.connect = async () => ({
    query: async (sql, values) => {
      clientQueries.push({ sql, values });
      if (sql.includes("SELECT upload_id, file_name")) {
        return { rows: [{ upload_id: photoUploadId, file_name: "captured-photo.jpg" }] };
      }
      if (sql.includes("INSERT INTO public.field_tracking_leads")) {
        return { rows: [{ id: 25, lead_name: values[3], lead_type: values[13] }] };
      }
      return { rows: [] };
    },
    release() {},
  });

  try {
    const result = await createLead({
      auth: { userId: 12 },
      body: {
        latitude: 18.5,
        longitude: 73.8,
        gps_accuracy_meters: 5,
        ...body,
      },
    });
    return { result, clientQueries };
  } finally {
    pool.query = originalQuery;
    pool.connect = originalConnect;
  }
}

test("createLead stores fields for all lead types with a required photo", async () => {
  const retail = await createLeadWithMockedDatabase({
    lead_type: "retail",
    retail_type: "shop",
    shop_name: "Retail Shop",
    current_brand: "Brand R",
    current_brand_rate: 12.5,
    shop_photo_upload_id: photoUploadId,
  });
  let insert = retail.clientQueries.find(({ sql }) => sql.includes("INSERT INTO public.field_tracking_leads"));
  assert.equal(insert.values[3], "Retail Shop");
  assert.equal(insert.values[13], "retail");
  assert.equal(insert.values[14], "Retail Shop");
  assert.equal(insert.values[15], "Brand R");
  assert.equal(insert.values[16], 12.5);
  assert.equal(insert.values[22], "shop");

  const dealer = await createLeadWithMockedDatabase({
    lead_type: "retail",
    retail_type: "dealer",
    dealer_name: "Dealer One",
    dealer_capacity: "120 bags/month",
    contact_person: "Alex",
    current_brand: "Brand D",
    current_brand_rate: 18,
    shop_photo_upload_id: photoUploadId,
  });
  insert = dealer.clientQueries.find(({ sql }) => sql.includes("INSERT INTO public.field_tracking_leads"));
  assert.equal(insert.values[3], "Dealer One");
  assert.equal(insert.values[13], "retail");
  assert.equal(insert.values[18], null);
  assert.equal(insert.values[19], "Dealer One");
  assert.equal(insert.values[20], "120 bags/month");
  assert.equal(insert.values[22], "dealer");

  const shop = await createLeadWithMockedDatabase({
    lead_type: "retail",
    retail_type: "shop",
    shop_name: "Shop One",
    contact_person: "Taylor",
    shop_photo_upload_id: photoUploadId,
  });
  insert = shop.clientQueries.find(({ sql }) => sql.includes("INSERT INTO public.field_tracking_leads"));
  assert.equal(insert.values[13], "retail");
  assert.equal(insert.values[14], "Shop One");
  assert.equal(insert.values[5], "Taylor");
  assert.equal(insert.values[22], "shop");

  const project = await createLeadWithMockedDatabase({
    lead_type: "project",
    site_name: "Project Site",
    group_name: "Group A",
    contact_person: "Jordan",
    shop_photo_upload_id: photoUploadId,
  });
  insert = project.clientQueries.find(({ sql }) => sql.includes("INSERT INTO public.field_tracking_leads"));
  assert.equal(insert.values[3], "Project Site");
  assert.equal(insert.values[12], "/uploads/field-tracking-private/captured-photo.jpg");
  assert.equal(insert.values[13], "project");
  assert.equal(insert.values[17], "Project Site");
  assert.equal(insert.values[18], null);
  assert.equal(insert.values[21], "Group A");
  assert.equal(insert.values[22], null);
  assert.equal(project.clientQueries.some(({ sql }) => sql.includes("SELECT upload_id, file_name")), true);
});

test("createLead requires a captured photo for Dealer leads", async () => {
  await assert.rejects(
    createLeadWithMockedDatabase({
      lead_type: "retail",
      retail_type: "dealer",
      dealer_name: "Dealer One",
    }),
    /Capture and upload a new shop\/site photo/
  );
});

test("createLead requires a captured photo for Project leads", async () => {
  await assert.rejects(
    createLeadWithMockedDatabase({
      lead_type: "project",
      site_name: "Project Site",
      contact_person: "Jordan",
    }),
    /Capture and upload a new shop\/site photo/
  );
});

test("createLead requires a Retail Type when the main lead type is Retail", async () => {
  await assert.rejects(
    createLeadWithMockedDatabase({
      lead_type: "retail",
      shop_name: "Shop One",
      shop_photo_upload_id: photoUploadId,
    }),
    /Retail Type is required/
  );
});

test("updateLead persists the main and Retail Type and clears the old subtype fields", async () => {
  const originalQuery = pool.query;
  const queries = [];
  pool.query = async (sql, values) => {
    queries.push({ sql, values });
    if (sql.includes("FROM public.users")) {
      return { rows: [{ id: 8, employee_name: "Test Employee" }] };
    }
    if (sql.includes("UPDATE public.field_tracking_leads")) {
      return { rows: [{ id: 25, lead_type: values[6], retail_type: values[15] }] };
    }
    return {
      rows: [{
        id: 25,
        employee_id: 8,
        lead_type: "retail",
        retail_type: "shop",
        lead_name: "Old Shop",
        shop_name: "Old Shop",
        contact_person: "Alex",
        current_brand: "Brand R",
        current_brand_rate: 12,
      }],
    };
  };

  try {
    const updated = await updateLead({
      auth: { userId: 12 },
      body: {
        lead_type: "retail",
        retail_type: "dealer",
        dealer_name: "Dealer Two",
        dealer_capacity: "200 bags/month",
        contact_person: "Taylor",
        current_brand_rate: null,
      },
    }, 25);
    const update = queries.find(({ sql }) => sql.includes("UPDATE public.field_tracking_leads"));
    assert.equal(updated.lead_type, "retail");
    assert.equal(updated.retail_type, "dealer");
    assert.equal(update.values[6], "retail");
    assert.equal(update.values[7], null);
    assert.equal(update.values[9], null);
    assert.equal(update.values[12], "Dealer Two");
    assert.equal(update.values[13], "200 bags/month");
    assert.equal(update.values[15], "dealer");
  } finally {
    pool.query = originalQuery;
  }
});
