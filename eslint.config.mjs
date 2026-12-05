import coreWebVitals from "eslint-config-next/core-web-vitals";
import typescript from "eslint-config-next/typescript";

const eslintConfig = [
  ...coreWebVitals,
  ...typescript,
  {
    // `.next*` covers the live distDir and the update staging/previous trees;
    // generated chunks are not source and take minutes to lint.
    ignores: ["**/src-tauri/target", "**/src-tauri/gen", "**/.next*/**"],
  },
  {
    rules: {
      "react-hooks/immutability": "off",
      "react-hooks/refs": "off",
      "react-hooks/set-state-in-effect": "off",
    },
  },
];

export default eslintConfig;
