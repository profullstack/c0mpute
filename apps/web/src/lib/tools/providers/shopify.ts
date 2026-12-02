// Shopify with an Admin API access token from a custom app, for one shop
// (<shop>.myshopify.com). GraphQL Admin API: https://shopify.dev/docs/api/admin-graphql

import type { ProviderModule } from "./types";
import { arr, cut, limit, matchArg, num, obj, optStr, s, str, labelFrom } from "./shared";

export const SHOPIFY_API_VERSION = "2026-10";
const gql = (c: any, q: string, v: Record<string, unknown> = {}) => c.graphql(`/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, q, v);
const page = (conn: any, map: (n: any) => unknown) => ({ items: arr(conn?.nodes).map(map), next: conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null });
const money = (m: any) => (m?.shopMoney ? `${m.shopMoney.amount} ${m.shopMoney.currencyCode}` : null);
const gid = (kind: string, v: string) => (v.startsWith("gid://") ? v : `gid://shopify/${kind}/${v}`);
const ID = /^(gid:\/\/shopify\/[A-Za-z]+\/)?\d{1,20}$/;
const LIST = obj({ query: s("Shopify search syntax, e.g. `status:active` or `created_at:>2026-01-01`."), first: limit(20, 100), after: s("Paging cursor from a previous answer.") });

export const shopify: ProviderModule = {
  id: "shopify",
  name: "Shopify",
  blurb: "Products, orders and customers in your Shopify store.",
  apiBase: null,
  base: (f) => `https://${f.shop}.myshopify.com`,
  hosts: [".myshopify.com"],
  token: {
    label: "Admin API access token",
    hint: "A custom app's Admin API access token (shpat_...) with read_products, read_orders, read_customers (and write_products for create_product), and your shop name.",
    docs: "https://help.shopify.com/en/manual/apps/app-types/custom-apps",
  },
  fields: [{ key: "shop", label: "shop", placeholder: "acme (for acme.myshopify.com)" }],
  prepare: (token, f) => ({ secret: token, fields: { shop: labelFrom(f.shop ?? "", ".myshopify.com", "shop") } }),
  header: (t) => ({ "x-shopify-access-token": t }),
  verify: async (c) => (await gql(c, "{ shop { name } }"))?.shop?.name ?? null,
  tags: ["commerce"],
  actions: [
    {
      action: "list_products",
      description: "List products in the Shopify store.",
      params: LIST,
      write: false,
      run: async (a, c) =>
        page(
          (await gql(c, "query($first: Int!, $after: String, $query: String) { products(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: true) { nodes { id title handle status vendor productType totalInventory updatedAt } pageInfo { hasNextPage endCursor } } }", { first: num(a, "first", 20, 1, 100), after: optStr(a, "after", 300) ?? null, query: optStr(a, "query", 500) ?? null }))?.products,
          (n) => n,
        ),
    },
    {
      action: "list_orders",
      description: "List recent Shopify orders, newest first.",
      params: LIST,
      write: false,
      run: async (a, c) =>
        page(
          (await gql(c, "query($first: Int!, $after: String, $query: String) { orders(first: $first, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) { nodes { id name createdAt displayFinancialStatus displayFulfillmentStatus email totalPriceSet { shopMoney { amount currencyCode } } } pageInfo { hasNextPage endCursor } } }", { first: num(a, "first", 20, 1, 100), after: optStr(a, "after", 300) ?? null, query: optStr(a, "query", 500) ?? null }))?.orders,
          (n) => ({ id: n.id, name: n.name, created_at: n.createdAt, financial_status: n.displayFinancialStatus, fulfillment_status: n.displayFulfillmentStatus, email: n.email, total: money(n.totalPriceSet) }),
        ),
    },
    {
      action: "get_order",
      description: "Read one Shopify order with its line items.",
      params: obj({ id: s("Order id (number or gid://shopify/Order/...).") }, ["id"]),
      write: false,
      run: async (a, c) => {
        const o = (await gql(c, "query($id: ID!) { order(id: $id) { id name createdAt displayFinancialStatus displayFulfillmentStatus email note totalPriceSet { shopMoney { amount currencyCode } } lineItems(first: 50) { nodes { title quantity sku } } } }", { id: gid("Order", matchArg(a, "id", ID, "an order id")) }))?.order;
        return o ? { id: o.id, name: o.name, created_at: o.createdAt, financial_status: o.displayFinancialStatus, fulfillment_status: o.displayFulfillmentStatus, email: o.email, note: cut(o.note, 2000), total: money(o.totalPriceSet), items: arr(o.lineItems?.nodes) } : null;
      },
    },
    {
      action: "list_customers",
      description: "List or search Shopify customers.",
      params: LIST,
      write: false,
      run: async (a, c) =>
        page(
          (await gql(c, "query($first: Int!, $after: String, $query: String) { customers(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: true) { nodes { id displayName email numberOfOrders updatedAt } pageInfo { hasNextPage endCursor } } }", { first: num(a, "first", 20, 1, 100), after: optStr(a, "after", 300) ?? null, query: optStr(a, "query", 500) ?? null }))?.customers,
          (n) => n,
        ),
    },
    {
      action: "create_product",
      description: "Create a Shopify product (as a draft unless status says otherwise).",
      params: obj({ title: s("Product title."), description_html: s("Description (HTML)."), vendor: s("Vendor."), product_type: s("Product type."), status: s("DRAFT (default), ACTIVE or ARCHIVED.", { enum: ["DRAFT", "ACTIVE", "ARCHIVED"] }) }, ["title"]),
      write: true,
      run: async (a, c) => {
        const product: Record<string, unknown> = { title: str(a, "title", 255), status: ["ACTIVE", "ARCHIVED"].includes(String(a.status)) ? a.status : "DRAFT" };
        const d = optStr(a, "description_html", 60_000);
        if (d) product.descriptionHtml = d;
        const v = optStr(a, "vendor", 255);
        if (v) product.vendor = v;
        const t = optStr(a, "product_type", 255);
        if (t) product.productType = t;
        const r = (await gql(c, "mutation($product: ProductCreateInput!) { productCreate(product: $product) { product { id title handle status } userErrors { field message } } }", { product }))?.productCreate;
        const errs = arr(r?.userErrors);
        if (errs.length) return { created: false, errors: errs };
        return { created: true, product: r?.product ?? null };
      },
    },
  ],
};
