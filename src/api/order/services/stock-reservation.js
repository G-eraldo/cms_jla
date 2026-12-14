"use strict";

const RESERVATION_MINUTES = 30;
const ORDER_REFERENCE_PATTERN = /^JLA-\d{8}-[A-F0-9]{8,32}$/;
const PAYMENT_VIEW_FIELDS = [
  "reference",
  "molliePaymentId",
  "paymentStatus",
  "fulfillmentStatus",
  "confirmationEmailSentAt",
  "refundStatus",
  "refundRequestedAt",
  "mollieRefundId",
  "checkoutKey",
];
const { termsHash, termsSnapshot, TERMS_VERSION } = require("./terms");
const { notifyPaymentAdjustment } = require("./ntfy");
const { notifyRefundCustomer } = require("./refund-email");
const {
  PromoCodeError,
  normalizeCode,
  validatePromoCode,
} = require("../../promo-code/services/promo-code");
const TERMINAL_PAYMENT_STATUSES = new Set(["failed", "canceled", "expired"]);

class ReservationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const value = (input, maxLength = 255) =>
  String(input || "")
    .trim()
    .slice(0, maxLength);
const amount = (input) => Math.round(Number(input) * 100) / 100;
const nowIso = () => new Date().toISOString();
const activeReservation = (order) =>
  order?.stockReservedAt &&
  !order?.stockReservationReleasedAt &&
  !order?.stockDecrementedAt;

function shippingAmountFor(method, subtotalAmount) {
  if (method === "pickup") return subtotalAmount >= 45 ? 0 : 3.9;
  return subtotalAmount >= 80 ? 0 : 7.9;
}

async function loadProductStockRows(strapi, trx, productDocumentId) {
  return strapi.db
    .getConnection("products")
    .transacting(trx)
    .where({ document_id: productDocumentId })
    .forUpdate()
    .select("id", "stock", "published_at");
}

async function adjustPublishedStock(
  strapi,
  trx,
  productDocumentId,
  delta,
  { requirePublished = delta < 0 } = {},
) {
  const productRows = await loadProductStockRows(
    strapi,
    trx,
    productDocumentId,
  );
  const publishedRows = productRows.filter((row) => row.published_at);
  if (requirePublished && !publishedRows.length) {
    throw new ReservationError(
      "Le stock d’un bijou vient d’être mis à jour. Veuillez actualiser votre panier.",
      409,
    );
  }

  // A product can be unpublished while a checkout reservation is active.
  // Return the reserved units to its draft row so a later republish does not
  // resurrect an artificially reduced stock count. A deleted product has no
  // stock left to restore, but must not prevent the reservation being closed.
  if (delta > 0 && publishedRows.length === 0) {
    const draftIds = productRows.map((row) => row.id);
    if (!draftIds.length) return;
    const changed = await strapi.db
      .getConnection("products")
      .transacting(trx)
      .whereIn("id", draftIds)
      .increment("stock", delta);
    if (changed !== draftIds.length) {
      throw new ReservationError(
        "Le stock d’un bijou vient d’être mis à jour. Veuillez actualiser votre panier.",
        409,
      );
    }
    return;
  }

  if (delta < 0) {
    const quantity = Math.abs(delta);
    if (publishedRows.some((row) => Number(row.stock) < quantity)) {
      throw new ReservationError(
        "Le stock d’un bijou vient d’être mis à jour. Veuillez actualiser votre panier.",
        409,
      );
    }
  }

  const publishedIds = publishedRows.map((row) => row.id);
  const query = strapi.db
    .getConnection("products")
    .transacting(trx)
    .whereIn("id", publishedIds);
  const changed =
    delta >= 0
      ? await query.increment("stock", delta)
      : await query.decrement("stock", Math.abs(delta));
  if (changed !== publishedRows.length) {
    throw new ReservationError(
      "Le stock d’un bijou vient d’être mis à jour. Veuillez actualiser votre panier.",
      409,
    );
  }

  const nextStock = Number(publishedRows[0].stock) + delta;
  const draftIds = productRows
    .filter((row) => !row.published_at)
    .map((row) => row.id);
  if (draftIds.length) {
    await strapi.db
      .getConnection("products")
      .transacting(trx)
      .whereIn("id", draftIds)
      .update({ stock: Math.max(0, nextStock) });
  }
}

function normalizedLines(lines) {
  if (!Array.isArray(lines) || !lines.length) {
    throw new ReservationError("Votre panier est vide.");
  }

  const grouped = new Map();
  for (const line of lines) {
    const productDocumentId = value(line?.productDocumentId, 100);
    const quantity = Number(line?.quantity);
    if (!productDocumentId || !Number.isInteger(quantity) || quantity < 1) {
      throw new ReservationError("Votre panier contient un article invalide.");
    }
    grouped.set(
      productDocumentId,
      (grouped.get(productDocumentId) || 0) + quantity,
    );
  }

  const result = [...grouped]
    .map(([productDocumentId, quantity]) => ({ productDocumentId, quantity }))
    .sort((left, right) =>
      left.productDocumentId.localeCompare(right.productDocumentId),
    );

  if (result.some((line) => line.quantity > 10)) {
    throw new ReservationError(
      "La quantité maximale par bijou est de 10 exemplaires.",
    );
  }
  return result;
}

function normalizedPayload(payload) {
  const customer = payload?.customer || {};
  const delivery = payload?.delivery || {};
  const required = [
    "firstName",
    "lastName",
    "email",
    "phone",
    "addressLine1",
    "postalCode",
    "city",
  ];
  if (required.some((field) => !value(customer[field]))) {
    throw new ReservationError(
      "Veuillez compléter vos informations de livraison.",
    );
  }
  if (!["home", "pickup"].includes(delivery.method)) {
    throw new ReservationError("Mode de livraison invalide.");
  }
  if (
    delivery.method === "pickup" &&
    (!value(delivery.pickupPoint) || !value(delivery.pickupPointId))
  ) {
    throw new ReservationError(
      "Veuillez sélectionner un point relais Mondial Relay.",
    );
  }

  const reference = value(payload?.reference, 48);
  if (!ORDER_REFERENCE_PATTERN.test(reference)) {
    throw new ReservationError("Référence de commande invalide.");
  }

  return {
    reference,
    checkoutKey: value(payload?.checkoutKey, 64) || null,
    customer: {
      firstName: value(customer.firstName, 100),
      lastName: value(customer.lastName, 100),
      email: value(customer.email, 150).toLowerCase(),
      phone: value(customer.phone, 30),
      addressLine1: value(customer.addressLine1, 200),
      addressLine2: value(customer.addressLine2, 200) || null,
      postalCode: value(customer.postalCode, 20),
      city: value(customer.city, 100),
    },
    delivery: {
      method: delivery.method,
      pickupPoint: value(delivery.pickupPoint, 200) || null,
      pickupPointId: value(delivery.pickupPointId, 100) || null,
    },
    lines: normalizedLines(payload?.items),
    promoCode: normalizeCode(payload?.promoCode) || null,
  };
}

async function getOrder(strapi, documentId) {
  return strapi.documents("api::order.order").findOne({
    documentId,
    fields: [
      "reference",
      "paymentStatus",
      "fulfillmentStatus",
      "molliePaymentId",
      "totalAmount",
      "currency",
      "paidAt",
      "stockReservedAt",
      "stockReservationExpiresAt",
      "stockReservationReleasedAt",
      "stockDecrementedAt",
      "refundStatus",
      "checkoutKey",
    ],
    populate: { items: { fields: ["productDocumentId", "quantity"] } },
  });
}

async function releaseReservation(strapi, documentId) {
  const order = await getOrder(strapi, documentId);
  if (!order || !activeReservation(order)) return false;

  const releasedAt = nowIso();
  return strapi.db.transaction(async ({ trx }) => {
    const claimed = await strapi.db
      .getConnection("orders")
      .transacting(trx)
      .where({ document_id: documentId })
      .whereNull("stock_reservation_released_at")
      .whereNull("stock_decremented_at")
      .update({ stock_reservation_released_at: releasedAt });
    if (claimed !== 1) return false;

    for (const item of normalizedLines(order.items)) {
      await adjustPublishedStock(
        strapi,
        trx,
        item.productDocumentId,
        item.quantity,
      );
    }
    return true;
  });
}

async function releaseExpiredReservations(strapi) {
  const expired = await strapi.db
    .getConnection("orders")
    .select("document_id")
    .where("stock_reservation_expires_at", "<=", nowIso())
    .whereNull("stock_reservation_released_at")
    .whereNull("stock_decremented_at")
    .where({ payment_status: "pending" });

  for (const order of expired) {
    try {
      await releaseReservation(strapi, order.document_id);
    } catch (error) {
      strapi.log.error(
        `Échec de la libération de la réservation ${order.document_id} : ${error.message}`,
      );
    }
  }
}

async function findReusableReservation(strapi, checkoutKey) {
  if (!checkoutKey) return null;
  const existing = await strapi.documents("api::order.order").findMany({
    filters: { checkoutKey },
    fields: [
      "reference",
      "paymentStatus",
      "molliePaymentId",
      "stockReservedAt",
      "stockReservationExpiresAt",
      "stockReservationReleasedAt",
      "stockDecrementedAt",
      "totalAmount",
      "checkoutKey",
    ],
    limit: 1,
  });
  const order = existing[0];
  if (!order) return null;
  if (activeReservation(order) && order.paymentStatus === "pending")
    return order;
  await strapi.documents("api::order.order").update({
    documentId: order.documentId,
    data: { checkoutKey: null },
  });
  return null;
}

async function reserveOrder(strapi, payload) {
  const input = normalizedPayload(payload);
  await releaseExpiredReservations(strapi);
  const reusable = await findReusableReservation(strapi, input.checkoutKey);
  if (reusable) return reusable;

  const products = await strapi.documents("api::product.product").findMany({
    fields: ["name", "price", "stock"],
    filters: {
      documentId: { $in: input.lines.map((line) => line.productDocumentId) },
    },
    status: "published",
    limit: input.lines.length,
  });
  const productsById = new Map(
    products.map((product) => [product.documentId, product]),
  );
  const missing = input.lines.find(
    (line) => !productsById.has(line.productDocumentId),
  );
  if (missing)
    throw new ReservationError(
      "Un bijou de votre panier n'est plus disponible.",
      409,
    );

  const items = input.lines.map((line) => {
    const product = productsById.get(line.productDocumentId);
    const price = amount(product.price);
    if (!Number.isFinite(price) || price < 0) {
      throw new ReservationError("Le prix d'un bijou est indisponible.", 503);
    }
    return {
      productDocumentId: product.documentId,
      productName: product.name,
      unitPrice: price,
      quantity: line.quantity,
    };
  });
  const subtotalAmount = amount(
    items.reduce((total, item) => total + item.unitPrice * item.quantity, 0),
  );
  let promotion = null;
  try {
    promotion = input.promoCode
      ? await validatePromoCode(strapi, input.promoCode, subtotalAmount)
      : null;
  } catch (error) {
    if (error instanceof PromoCodeError)
      throw new ReservationError(error.message, error.statusCode);
    throw error;
  }
  const discountAmount = amount(promotion?.discountAmount || 0);
  const shippingAmount = shippingAmountFor(
    input.delivery.method,
    subtotalAmount,
  );
  const reservedAt = nowIso();
  const expiresAt = new Date(
    Date.now() + RESERVATION_MINUTES * 60 * 1000,
  ).toISOString();

  try {
    return await strapi.db.transaction(async ({ trx }) => {
      for (const item of items) {
        try {
          await adjustPublishedStock(
            strapi,
            trx,
            item.productDocumentId,
            -item.quantity,
          );
        } catch (error) {
          if (error instanceof ReservationError) {
            throw new ReservationError(
              `Le stock de « ${item.productName} » vient d’être mis à jour. Veuillez actualiser votre panier.`,
              409,
            );
          }
          throw error;
        }
      }

      return strapi.documents("api::order.order").create({
        data: {
          reference: input.reference,
          ...input.customer,
          country: "France",
          deliveryMethod: input.delivery.method,
          pickupPoint: input.delivery.pickupPoint,
          pickupPointId: input.delivery.pickupPointId,
          items,
          subtotalAmount,
          promoCode: promotion?.code || null,
          promoKind: promotion?.kind || null,
          promoValue: promotion?.value || null,
          discountAmount,
          shippingAmount,
          totalAmount: amount(subtotalAmount - discountAmount + shippingAmount),
          currency: "EUR",
          paymentStatus: "pending",
          fulfillmentStatus: "pending",
          stockReservedAt: reservedAt,
          stockReservationExpiresAt: expiresAt,
          refundStatus: "not_required",
          // Server-side proof: the client only signals acceptance; this immutable
          // snapshot identifies exactly what was accepted at this instant.
          checkoutKey: input.checkoutKey,
          termsVersion: TERMS_VERSION,
          termsHash: termsHash(),
          termsSnapshot: termsSnapshot(),
          termsAcceptedAt: reservedAt,
        },
      });
    });
  } catch (error) {
    if (error instanceof ReservationError) throw error;
    throw new ReservationError(
      "La réservation du stock est temporairement indisponible.",
      503,
    );
  }
}

async function attachMolliePayment(strapi, documentId, molliePaymentId) {
  const order = await getOrder(strapi, documentId);
  if (!order || !/^tr_[A-Za-z0-9]+$/.test(molliePaymentId || "")) {
    throw new ReservationError(
      "La réservation de commande n'est plus disponible.",
      409,
    );
  }
  if (order.molliePaymentId === molliePaymentId) return;
  if (order.molliePaymentId) {
    throw new ReservationError("Un autre paiement est déjà rattaché.", 409);
  }
  await verifyMolliePayment(order, molliePaymentId);
  const claimed = await strapi.db
    .getConnection("orders")
    .where({ document_id: documentId })
    .whereIn("payment_status", ["pending", "failed", "canceled", "expired"])
    .whereNull("mollie_payment_id")
    .update({ mollie_payment_id: molliePaymentId });
  if (claimed === 1) return;
  const latest = await getOrder(strapi, documentId);
  if (latest?.molliePaymentId === molliePaymentId) return;
  throw new ReservationError("Un autre paiement est déjà rattaché.", 409);
}

function cents(value) {
  const text = String(value || "");
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return null;
  const [euros, fraction = ""] = text.split(".");
  return Number(euros) * 100 + Number(fraction.padEnd(2, "0"));
}

async function verifyMolliePayment(order, paymentId = order.molliePaymentId) {
  const apiKey = process.env.MOLLIE_API_KEY;
  if (!apiKey) {
    throw new ReservationError("Le paiement n’a pas pu être vérifié.", 503);
  }
  if (!paymentId) {
    throw new ReservationError(
      "Le paiement n’est pas rattaché à la commande.",
      409,
    );
  }

  const response = await fetch(
    `https://api.mollie.com/v2/payments/${encodeURIComponent(paymentId)}`,
    {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8000),
    },
  );
  if (!response.ok) {
    throw new ReservationError("Le paiement n’a pas pu être vérifié.", 502);
  }
  const payment = await response.json();
  let metadata = payment.metadata;
  if (typeof metadata === "string") {
    try {
      metadata = JSON.parse(metadata);
    } catch {
      metadata = null;
    }
  }
  const metadataDocumentId =
    metadata?.orderDocumentId || metadata?.order_document_id;
  if (
    payment.id !== paymentId ||
    metadataDocumentId !== order.documentId ||
    payment.amount?.currency !== order.currency ||
    cents(payment.amount?.value) === null ||
    cents(payment.amount?.value) !== cents(order.totalAmount)
  ) {
    throw new ReservationError(
      "Le montant ou l'identité du paiement ne correspond pas à cette commande.",
      409,
    );
  }
  return payment;
}

async function verifyMolliePaid(order) {
  const payment = await verifyMolliePayment(order);
  if (payment.status !== "paid") {
    throw new ReservationError("Le paiement n’est pas encaissé.", 409);
  }
  return payment;
}

function paymentReversalAmounts(payment, order) {
  const currency = payment.amount?.currency;
  if (!currency || currency !== order.currency) return null;
  if (
    (payment.amountRefunded && payment.amountRefunded.currency !== currency) ||
    (payment.amountChargedBack &&
      payment.amountChargedBack.currency !== currency)
  )
    return null;
  const refunded = payment.amountRefunded
    ? cents(payment.amountRefunded.value)
    : 0;
  const chargedBack = payment.amountChargedBack
    ? cents(payment.amountChargedBack.value)
    : 0;
  const total = cents(order.totalAmount);
  if (refunded === null || chargedBack === null || total === null) return null;
  return { refunded, chargedBack, total, reversed: refunded + chargedBack };
}

async function recordExternalPaymentReversal(strapi, order, payment) {
  const amounts = paymentReversalAmounts(payment, order);
  if (!amounts || amounts.reversed <= 0) return false;

  async function sendRefundNotice() {
    if (amounts.refunded <= 0) return;
    try {
      await notifyRefundCustomer(
        strapi,
        order.documentId,
        amounts.refunded,
        order.currency,
      );
    } catch (error) {
      strapi.log.error(
        `E-mail de remboursement ${order.reference} : ${error.message}`,
      );
    }
  }

  // An automatic refund already has a durable reconciliation path. Preserve
  // its state unless Mollie reports a chargeback, which needs manual review.
  if (
    amounts.chargedBack === 0 &&
    ["pending", "processing"].includes(order.refundStatus)
  ) {
    await sendRefundNotice();
    return false;
  }

  const fullReversal = amounts.reversed >= amounts.total;
  const refundStatus =
    amounts.chargedBack === 0 && amounts.refunded >= amounts.total
      ? "refunded"
      : "failed";
  const paymentStatus = fullReversal ? "refunded" : "paid";
  if (
    order.paymentStatus === paymentStatus &&
    order.refundStatus === refundStatus
  ) {
    await sendRefundNotice();
    return true;
  }
  const update = {
    payment_status: paymentStatus,
    refund_status: refundStatus,
    refund_requested_at: nowIso(),
  };
  const query = strapi.db
    .getConnection("orders")
    .where({ document_id: order.documentId, mollie_payment_id: payment.id })
    .whereIn("payment_status", [
      "pending",
      "failed",
      "canceled",
      "expired",
      "paid",
      "refunded",
    ]);
  const cancelFulfillment =
    fullReversal || !["paid", "refunded"].includes(order.paymentStatus);
  if (fullReversal) {
    query.where(function () {
      this.where("payment_status", "!=", "refunded").orWhere(
        "refund_status",
        "!=",
        refundStatus,
      );
    });
  } else {
    query.whereNot({ refund_status: "failed" });
  }
  if (cancelFulfillment) update.fulfillment_status = "canceled";
  const notice = `ACTION REQUISE - ${order.reference} : Mollie signale ${formatCents(amounts.reversed)} reverses (${formatCents(amounts.refunded)} rembourses, ${formatCents(amounts.chargedBack)} contestes). Verifiez la commande et la preparation/expedition.`;
  const changed = await query.update(update);
  if (!changed) {
    await sendRefundNotice();
    return true;
  }
  if (cancelFulfillment) {
    await strapi.db
      .getConnection("orders")
      .where({ document_id: order.documentId })
      .whereIn("fulfillment_status", ["pending", "processing"])
      .update({ fulfillment_status: "canceled" });
  }
  try {
    // Persist financial and fulfillment state before contacting ntfy.
    await notifyPaymentAdjustment(notice);
  } catch (error) {
    strapi.log.error(
      `Alerte de rapprochement manquante pour ${order.reference} : ${error.message}. Vérification manuelle des journaux requise.`,
    );
  }

  await sendRefundNotice();

  return true;
}

function formatCents(value) {
  return new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency: "EUR",
  }).format(value / 100);
}

async function confirmPaidReservation(strapi, documentId) {
  const order = await getOrder(strapi, documentId);
  if (!order) throw new ReservationError("Commande introuvable.", 404);
  const payment = await verifyMolliePaid(order);
  const reversal = paymentReversalAmounts(payment, order);
  if (reversal?.reversed > 0) {
    if (!["paid", "refunded"].includes(order.paymentStatus)) {
      await releaseReservation(strapi, documentId);
    }
    if (
      reversal.chargedBack === 0 &&
      ["pending", "processing"].includes(order.refundStatus)
    ) {
      return {
        status: "refund_pending",
        refundRequired: order.refundStatus === "pending",
      };
    }
    await recordExternalPaymentReversal(strapi, order, payment);
    return {
      status:
        reversal.chargedBack > 0
          ? "refund_review"
          : reversal.reversed >= reversal.total
            ? "refunded"
            : "refund_review",
      refundRequired: false,
    };
  }
  if (order.paymentStatus === "paid") {
    if (order.refundStatus === "refunded") {
      return { status: "refunded", refundRequired: false };
    }
    if (order.refundStatus === "failed") {
      return { status: "refund_failed", refundRequired: false };
    }
    return {
      status:
        order.fulfillmentStatus === "canceled" ? "refund_pending" : "paid",
      refundRequired: order.refundStatus === "pending",
    };
  }
  const paidAtIso = new Date(payment.paidAt || Date.now()).toISOString();
  const confirmedAt = nowIso();

  const claimed = await strapi.db.transaction(async ({ trx }) =>
    strapi.db
      .getConnection("orders")
      .transacting(trx)
      .where({ document_id: documentId, payment_status: "pending" })
      .whereNull("stock_reservation_released_at")
      .whereNull("stock_decremented_at")
      .where("stock_reservation_expires_at", ">=", paidAtIso)
      .update({
        stock_decremented_at: confirmedAt,
        payment_status: "paid",
        paid_at: paidAtIso,
      }),
  );

  if (claimed === 1) return { status: "paid", refundRequired: false };

  const latest = await getOrder(strapi, documentId);
  if (latest?.paymentStatus === "paid") {
    return {
      status:
        latest.refundStatus === "refunded"
          ? "refunded"
          : latest.fulfillmentStatus === "canceled"
            ? "refund_pending"
            : "paid",
      refundRequired: latest.refundStatus === "pending",
    };
  }

  await releaseReservation(strapi, documentId);
  const refundClaimed = await strapi.db
    .getConnection("orders")
    .where({ document_id: documentId })
    .whereIn("payment_status", ["pending", "failed", "canceled", "expired"])
    .whereNull("stock_decremented_at")
    .update({
      payment_status: "paid",
      paid_at: paidAtIso,
      fulfillment_status: "canceled",
      refund_status: "pending",
    });
  if (refundClaimed === 1)
    return { status: "refund_pending", refundRequired: true };
  const finalOrder = await getOrder(strapi, documentId);
  if (finalOrder?.paymentStatus === "paid") {
    return {
      status:
        finalOrder.refundStatus === "refunded"
          ? "refunded"
          : finalOrder.fulfillmentStatus === "canceled"
            ? "refund_pending"
            : "paid",
      refundRequired: finalOrder.refundStatus === "pending",
    };
  }
  throw new ReservationError(
    "La confirmation du paiement doit être retentée.",
    503,
  );
}

async function recordPaymentOutcome(strapi, documentId, paymentStatus) {
  if (!TERMINAL_PAYMENT_STATUSES.has(paymentStatus)) {
    throw new ReservationError("Statut de paiement invalide.", 400);
  }
  const changed = await strapi.db
    .getConnection("orders")
    .where({ document_id: documentId, payment_status: "pending" })
    .update({ payment_status: paymentStatus });
  return changed === 1;
}

async function claimRefund(strapi, documentId) {
  const claimed = await strapi.db
    .getConnection("orders")
    .where({
      document_id: documentId,
      payment_status: "paid",
      refund_status: "pending",
    })
    .update({ refund_status: "processing", refund_requested_at: nowIso() });
  return claimed === 1;
}

async function findPaymentView(strapi, filters) {
  if (filters.documentId) {
    return strapi.documents("api::order.order").findOne({
      documentId: filters.documentId,
      fields: PAYMENT_VIEW_FIELDS,
    });
  }

  const [order] = await strapi.documents("api::order.order").findMany({
    filters: filters.reference
      ? { reference: filters.reference }
      : { molliePaymentId: filters.molliePaymentId },
    fields: PAYMENT_VIEW_FIELDS,
    limit: 1,
  });
  return order || null;
}

/**
 * Confirme qu'une référence de commande appartient bien à l'adresse indiquée,
 * sans jamais renvoyer l'adresse enregistrée : seul un booléen sort de Strapi.
 * Connaître une référence ne suffit donc plus à déclencher un envoi vers une
 * adresse arbitraire (relais d'e-mail depuis le domaine de la boutique).
 */
async function matchesOrderCustomerEmail(strapi, reference, email) {
  const wantedReference = value(reference, 100).toUpperCase();
  const wantedEmail = value(email, 150).toLowerCase();
  if (!wantedReference || !wantedEmail) return false;

  const [order] = await strapi.documents("api::order.order").findMany({
    filters: { reference: { $eqi: wantedReference } },
    fields: ["email"],
    limit: 1,
  });
  if (!order) return false;
  return value(order.email, 150).toLowerCase() === wantedEmail;
}

async function anonymizeAbandonedOrders(strapi) {
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const filters = {
    paymentStatus: { $in: ["pending", "failed", "canceled", "expired"] },
    createdAt: { $lt: cutoff },
    $or: [
      { email: { $null: true } },
      { email: { $not: { $endsWith: "@invalid.invalid" } } },
    ],
  };
  const pageSize = 50;
  const maxPages = 10;
  let anonymized = 0;

  for (let page = 0; page < maxPages; page += 1) {
    const abandoned = await strapi.documents("api::order.order").findMany({
      filters,
      fields: ["email"],
      sort: ["createdAt:asc", "documentId:asc"],
      limit: pageSize,
    });
    if (!abandoned.length) break;

    for (const order of abandoned) {
      await releaseReservation(strapi, order.documentId);
      await strapi.documents("api::order.order").update({
        documentId: order.documentId,
        data: {
          firstName: "Anonymisé",
          lastName: "Anonymisé",
          email: `anonymized-${order.documentId}@invalid.invalid`,
          phone: "0000000000",
          addressLine1: "Anonymisé",
          addressLine2: null,
          pickupPoint: null,
        },
      });
      anonymized += 1;
    }
  }

  if (anonymized === pageSize * maxPages) {
    const [remaining] = await strapi.documents("api::order.order").findMany({
      filters: {
        ...filters,
      },
      fields: ["email"],
      sort: ["createdAt:asc", "documentId:asc"],
      limit: 1,
    });
    if (remaining) {
      strapi.log.error(
        `Anonymisation des commandes abandonnées incomplète : limite de ${pageSize * maxPages} atteinte.`,
      );
    }
  }
  return anonymized;
}

async function recordRefund(strapi, documentId, refund) {
  const status =
    refund?.status === "refunded"
      ? "refunded"
      : ["failed", "canceled"].includes(refund?.status)
        ? "failed"
        : "processing";
  const changed = await strapi.db
    .getConnection("orders")
    .where({ document_id: documentId, refund_status: "processing" })
    .update({
      mollie_refund_id: value(refund?.id, 100),
      refund_requested_at: nowIso(),
      refund_status: status,
    });
  if (changed && status === "refunded" && refund?.amount?.currency === "EUR") {
    const refundedCents = cents(refund.amount.value);
    if (refundedCents !== null) {
      try {
        await notifyRefundCustomer(strapi, documentId, refundedCents, "EUR");
      } catch (error) {
        strapi.log.error(
          `E-mail de remboursement ${documentId} : ${error.message}`,
        );
      }
    }
  }
  if (changed && status === "failed") {
    const order = await getOrder(strapi, documentId);
    if (order) {
      try {
        await notifyPaymentAdjustment(
          `ACTION REQUISE — Le remboursement Mollie de la commande ${order.reference} a échoué. Vérifiez le statut dans Mollie et organisez le remboursement manuellement si nécessaire.`,
        );
      } catch (error) {
        strapi.log.error(
          `Alerte de remboursement manquante pour ${order.reference} : ${error.message}`,
        );
      }
    }
  }
}

async function recordRefundFailure(strapi, documentId) {
  const changed = await strapi.db
    .getConnection("orders")
    .where({ document_id: documentId, refund_status: "processing" })
    .update({ refund_status: "failed" });
  if (!changed) return;
  const order = await getOrder(strapi, documentId);
  if (!order) return;
  try {
    await notifyPaymentAdjustment(
      `ACTION REQUISE — Le remboursement Mollie de la commande ${order.reference} reste à vérifier. Contrôlez dans Mollie si les fonds sont partis avant toute nouvelle demande.`,
    );
  } catch (error) {
    strapi.log.error(
      `Alerte de remboursement manquante pour ${order.reference} : ${error.message}`,
    );
  }
}

module.exports = {
  ReservationError,
  TERMINAL_PAYMENT_STATUSES,
  anonymizeAbandonedOrders,
  attachMolliePayment,
  claimRefund,
  confirmPaidReservation,
  findPaymentView,
  matchesOrderCustomerEmail,
  recordPaymentOutcome,
  recordRefund,
  recordRefundFailure,
  releaseExpiredReservations,
  recordExternalPaymentReversal,
  releaseReservation,
  reserveOrder,
  shippingAmountFor,
  verifyMolliePayment,
};
