import { checkRecipe } from "./check-recipe.mjs";

const recipes = new URL("./cloudflare-public.json", import.meta.url);
console.log(JSON.stringify(checkRecipe(recipes, process.argv.slice(2))));
