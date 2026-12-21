"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  buildOrderNotification,
} = require("../src/api/order/services/order-notifications");

test("le mail en cours de livraison reprend le suivi Sendcloud", () => {
  const email = buildOrderNotification(
    {
      reference: "JLA-20260911-ABCDEF12",
      firstName: "Ada",
      carrier: "Mondial Relay",
      trackingNumber: "6A1234567890",
      trackingUrl: "https://www.mondialrelay.fr/suivi-de-colis/?numero=6A1234567890",
      carrierStatus: "Parcel en route",
      deliveryMethod: "pickup",
      pickupPoint: "Relais Pressing — Doingt",
      city: "Doingt",
      postalCode: "80200",
    },
    "in_transit",
  );

  assert.match(email.subject, /en cours de livraison/);
  assert.match(email.html, /Mondial Relay/);
  assert.match(email.html, /6A1234567890/);
  assert.match(email.html, /En cours d’acheminement/);
  assert.match(email.html, /Relais Pressing/);
  assert.match(email.html, /Suivre mon colis/);
  assert.match(email.text, /6A1234567890/);
});

test("le mail de livraison propose un avis Google seulement si le lien est configuré", (t) => {
  const order = { reference: "JLA-20261221-AVIS0001", firstName: "Ada" };
  const previous = process.env.GOOGLE_REVIEW_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.GOOGLE_REVIEW_URL;
    else process.env.GOOGLE_REVIEW_URL = previous;
  });

  process.env.GOOGLE_REVIEW_URL = "https://g.page/r/CfOhSdcxyOlkEAE/review";
  const withReview = buildOrderNotification(order, "delivered");
  assert.match(withReview.html, /Laisser un avis sur Google/);
  assert.match(withReview.html, /href="https:\/\/g\.page\/r\/CfOhSdcxyOlkEAE\/review"/);
  assert.match(withReview.text, /https:\/\/g\.page\/r\/CfOhSdcxyOlkEAE\/review/);

  for (const value of [undefined, "javascript:alert(1)"]) {
    if (value === undefined) delete process.env.GOOGLE_REVIEW_URL;
    else process.env.GOOGLE_REVIEW_URL = value;
    const email = buildOrderNotification(order, "delivered");
    assert.doesNotMatch(email.html, /avis sur Google/);
    assert.doesNotMatch(email.text, /avis sur Google/);
  }

  process.env.GOOGLE_REVIEW_URL = "https://g.page/r/CfOhSdcxyOlkEAE/review";
  assert.doesNotMatch(buildOrderNotification(order, "shipped").html, /avis/);
});
