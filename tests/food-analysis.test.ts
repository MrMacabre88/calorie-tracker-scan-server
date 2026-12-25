import test from "node:test";
import assert from "node:assert/strict";
import { buildFoodAnalysisPrompt, parseFoodAnalysis, scaleFood } from "../shared/food-analysis";
import { buildMenuAnalysisPrompt, parseMenuAnalysis } from "../shared/menu-analysis";

test("food analysis prompt requests optional fibre, sugar, and sodiumMg", () => {
  const prompt = buildFoodAnalysisPrompt();
  assert.match(prompt, /"fibre"/);
  assert.match(prompt, /"sugar"/);
  assert.match(prompt, /"sodiumMg"/);
});

test("parseFoodAnalysis parses fibre/fiber, sugar/sugars, sodiumMg/sodium_mg and omits missing ones", () => {
  const parsed = parseFoodAnalysis(
    JSON.stringify({
      foods: [
        {
          name: "Oat bowl",
          calories: 320,
          protein: 11,
          carbs: 54,
          fat: 6,
          fiber: 7.45,
          sugars: "12.3 g",
          sodium_mg: "185 mg",
          servingSize: "1 bowl (300g)",
          confidence: "high",
        },
        {
          name: "Black coffee",
          calories: 5,
          protein: 0,
          carbs: 1,
          fat: 0,
          servingSize: "1 cup (250ml)",
          confidence: "high",
        },
      ],
      totalCalories: 325,
      description: "Breakfast",
    }),
  );
  assert.ok(parsed);
  assert.equal(parsed.foods.length, 2);
  assert.equal(parsed.foods[0].fibre, 7.5);
  assert.equal(parsed.foods[0].sugar, 12.3);
  assert.equal(parsed.foods[0].sodiumMg, 185);
  assert.equal("fibre" in parsed.foods[1], false);
  assert.equal("sugar" in parsed.foods[1], false);
  assert.equal("sodiumMg" in parsed.foods[1], false);

  const scaled = scaleFood(parsed.foods[0], 1.5);
  assert.equal(scaled.fibre, 11.3);
  assert.equal(scaled.sugar, 18.5);
  assert.equal(scaled.sodiumMg, 278);
});

test("menu analysis prompt and parser support optional fibre, sugar, and sodiumMg", () => {
  const prompt = buildMenuAnalysisPrompt("menu");
  assert.match(prompt, /"fibre"/);
  assert.match(prompt, /"sugar"/);
  assert.match(prompt, /"sodiumMg"/);

  const parsed = parseMenuAnalysis(
    JSON.stringify({
      kind: "menu",
      title: "Cafe",
      servings: 0,
      dishes: [
        {
          name: "Chicken salad",
          description: "with avocado",
          calories: 480,
          protein: 38,
          carbs: 18,
          fat: 26,
          fibre: 6.2,
          sugar: 4.5,
          sodiumMg: 620.4,
          servingSize: "1 bowl (~380g)",
          confidence: "medium",
        },
        {
          name: "Sparkling water",
          calories: 0,
          protein: 0,
          carbs: 0,
          fat: 0,
          servingSize: "1 glass (250ml)",
        },
      ],
      note: "Estimated.",
    }),
  );
  assert.ok(parsed);
  assert.equal(parsed.dishes[0].fibre, 6.2);
  assert.equal(parsed.dishes[0].sugar, 4.5);
  assert.equal(parsed.dishes[0].sodiumMg, 620);
  assert.equal("fibre" in parsed.dishes[1], false);
  assert.equal("sugar" in parsed.dishes[1], false);
  assert.equal("sodiumMg" in parsed.dishes[1], false);
});
