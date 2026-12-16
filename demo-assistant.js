(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.VeyraDemoAssistant = api;
})(typeof window !== "undefined" ? window : null, function () {
  "use strict";

  const facts = Object.freeze({
    checkIn: "3:00 PM",
    checkOut: "11:00 AM",
    breakfast: "7:00–10:30 AM at the Ocean Terrace",
    pool: "7:00 AM–8:00 PM"
  });

  function includesAny(text, terms) {
    return terms.some((term) => text.includes(term));
  }

  function respond(message) {
    if (typeof message !== "string" || !message.trim()) {
      return { reply: "Please enter a question about the fictional sample hotel.", needsHuman: false, mode: "offline-demo" };
    }

    const text = message.trim().toLowerCase();
    if (text.length > 4000) {
      return { reply: "Please keep your demo question under 4,000 characters.", needsHuman: false, mode: "offline-demo" };
    }

    if (includesAny(text, ["fire", "smoke", "gas leak", "can't breathe", "cannot breathe", "unconscious", "not breathing", "someone is hurt"])) {
      return {
        reply: "This demo cannot provide emergency assistance. Move away from immediate danger if safe, contact local emergency services now, and alert hotel staff. Do not wait for a chat response.",
        needsHuman: true,
        handoffReason: "Potential emergency; real-time assistance is required.",
        mode: "offline-demo"
      };
    }

    if (includesAny(text, ["allergy", "allergic", "allergen"])) {
      return {
        reply: "Food-allergy information must be confirmed directly by hotel staff, including ingredient and cross-contact details. Please speak with the restaurant team before ordering. This demo cannot verify food safety.",
        needsHuman: true,
        handoffReason: "Food allergy requires staff confirmation.",
        mode: "offline-demo"
      };
    }

    if (includesAny(text, ["book", "booking", "reservation", "available", "availability", "price", "rate", "cost", "refund", "cancel", "payment", "charge", "complaint", "urgent", "staff", "human", "person", "manager", "concierge"])) {
      return {
        reply: "That request needs confirmation from the hotel team. This is an offline demonstration: it cannot check live availability, quote real prices, change or create bookings, process payments or refunds, or notify staff. Please contact the hotel directly.",
        needsHuman: true,
        handoffReason: "The request requires a real hotel system or staff member.",
        mode: "offline-demo"
      };
    }

    if (includesAny(text, ["hello", "hi", "hey", "good morning", "good evening"])) {
      return { reply: "Hello! Welcome to Northstar Hotel, our fictional sample property. I’m Ava, the Veyra demo assistant. What would you like to know about the sample stay?", needsHuman: false, mode: "offline-demo" };
    }
    if (includesAny(text, ["check-in", "check in", "checkin", "check-out", "check out", "checkout"])) {
      return { reply: "For this fictional demo hotel, check-in is " + facts.checkIn + " and check-out is " + facts.checkOut + ". Early check-in and late check-out are not confirmed in this sample.", needsHuman: false, mode: "offline-demo" };
    }
    if (includesAny(text, ["breakfast", "food", "restaurant", "dining", "eat"])) {
      return { reply: "In this fictional sample, breakfast is served " + facts.breakfast + ". This is demonstration information, not a real hotel's menu or policy.", needsHuman: false, mode: "offline-demo" };
    }
    if (includesAny(text, ["pool", "swim"])) {
      return { reply: "The fictional Northstar Hotel sample pool is shown as open " + facts.pool + ". Real-property opening hours and safety rules must be confirmed with that hotel.", needsHuman: false, mode: "offline-demo" };
    }
    if (includesAny(text, ["airport", "transfer", "transport", "taxi", "ride"])) {
      return { reply: "Airport transfers are an example service in this demo only. No vehicle, driver, price or pickup has been checked or booked. A real concierge would need to confirm all details.", needsHuman: false, mode: "offline-demo" };
    }
    if (includesAny(text, ["wifi", "wi-fi", "internet"])) {
      return { reply: "The sample Wi-Fi details are fictional and intentionally not provided as usable credentials. A real hotel should share its current guest network details through an approved channel.", needsHuman: false, mode: "offline-demo" };
    }
    if (includesAny(text, ["gym", "fitness", "workout"])) {
      return { reply: "The fictional sample hotel includes a fitness room, but its equipment, access rules and opening hours are not verified. A real hotel team would need to confirm those details.", needsHuman: false, mode: "offline-demo" };
    }
    if (includesAny(text, ["nearby", "near by", "things to do", "attractions", "activities", "visit", "explore"])) {
      return { reply: "I can help plan a sample stay. Are you interested in beaches, local food, cultural sights, shopping or family activities? This demo does not use a real hotel's location or live local recommendations.", needsHuman: false, mode: "offline-demo" };
    }
    if (includesAny(text, ["room", "suite", "bed", "view", "balcony"])) {
      return { reply: "Ocean, Garden and Family are fictional room examples in this demo. Real room categories, features and availability must be checked with the property.", needsHuman: false, mode: "offline-demo" };
    }
    return {
      reply: "I can answer a few sample questions about check-in, breakfast, the pool, transport and facilities. For anything property-specific that is not in this fictional sample, I will not guess. Please contact the hotel for a verified answer.",
      needsHuman: false,
      mode: "offline-demo"
    };
  }

  return { respond, facts };
});
