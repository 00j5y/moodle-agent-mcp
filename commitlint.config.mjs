/** What git adds to help write the message, and leaves out. */
const COMMENT = /^#.*$/gm;
const PRODUCT = /claude|codex|openbot|chatgpt|copilot/i;

export default {
  extends: ["@commitlint/config-conventional"],
  plugins: [
    {
      rules: {
        "no-product": ({ raw }) => [
          !PRODUCT.test(raw.replaceAll(COMMENT, "")),
          "the message must describe the change, without the name of a product",
        ],
      },
    },
  ],
  rules: {
    "header-max-length": [2, "always", 100],
    "scope-empty": [2, "always"],
    "no-product": [2, "always"],
  },
};
