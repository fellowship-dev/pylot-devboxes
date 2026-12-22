import { checkRecipe } from "../packages/providers/cloudflare/check-recipe.mjs";

const recipes = new URL("../recipes/cloudflare-public.json", import.meta.url);
console.log(JSON.stringify(checkRecipe(recipes, process.argv.slice(2))));
