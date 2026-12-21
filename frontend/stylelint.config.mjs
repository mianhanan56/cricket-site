// Design-system guardrails only (see .claude/skills/design-standards.md); not a style formatter.
export default {
  customSyntax: 'postcss-scss',
  ignoreFiles: ['scss/**', '.next/**', 'node_modules/**', 'public/**'],
  rules: {
    'color-no-hex': [true, { message: 'Use a colour token from scss/component.scss, not a hex value' }],
    'declaration-no-important': [true, { message: 'Use specificity, not !important' }],
    'declaration-property-value-disallowed-list': [
      {
        'font-size': ['/^\\d*\\.?\\d+(px|rem)$/'],
        '/^border-(left|inline-start)$/': ['/^[2-6]px\\s+solid/'],
      },
      { message: (prop) => (prop === 'font-size' ? 'Use a $fs-* token' : 'Accent bar beside a heading is banned') },
    ],
  },
};
