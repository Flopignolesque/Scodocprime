// Écrit web/public/js/themes-data.js à partir du JSON produit par extract-themes.py (données seulement).
import fs from "node:fs";
const themes = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const out = `// Généré depuis app/src/main/java/fr/scodocprime/app/ui/Themes.kt par web/scripts/extract-themes.py — ne pas modifier à la main.
export const THEMES = ${JSON.stringify(themes, null, 1)};
`;
fs.writeFileSync(new URL("../public/js/themes-data.js", import.meta.url), out);
console.log(themes.length + " thèmes");
