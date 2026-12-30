/* Cheap no-undef guard so typos like sendMail (vs sendEmail) fail CI. */
module.exports = {
  root: true,
  env: {
    node: true,
    es2022: true
  },
  parserOptions: {
    ecmaVersion: 2022
  },
  ignorePatterns: [
    "node_modules/",
    "tests/",
    "scripts/",
    "content/",
    "vst/",
    "public/",
    "**/*.cjs"
  ],
  overrides: [
    {
      files: ["server.js", "services/**/*.js"],
      rules: {
        "no-undef": "error",
        "no-unused-vars": "off"
      }
    }
  ]
};
