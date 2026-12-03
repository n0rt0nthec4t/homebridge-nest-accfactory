// Configure lint rules and Node.js globals for the project's ES modules.
import stylistic from '@stylistic/eslint-plugin';
import parserTs from '@typescript-eslint/parser';
import globals from 'globals';

export default [{ files: ['homebridge-ui/public/**/*.js'], languageOptions: { globals: globals.browser } }, {
  ignores: ['dist'],
  plugins: {
    '@stylistic': stylistic,
  },
  languageOptions: {
    parser: parserTs,
    ecmaVersion: 'latest',
    sourceType: 'module',
    globals: globals.nodeBuiltin,
  },
  rules: {
    '@stylistic/semi': ['warn'],
    '@stylistic/quotes': ['warn', 'single'],
    '@stylistic/indent': ['warn', 2, {SwitchCase: 1, offsetTernaryExpressions: true}],
    '@stylistic/comma-dangle': ['warn', 'always-multiline'],
    '@stylistic/dot-notation': 'off',
    'eqeqeq': 'warn',
    'curly': ['warn', 'all'],
    '@stylistic/brace-style': ['warn'],
    'prefer-arrow-callback': ['warn'],
    '@stylistic/max-len': ['warn', 140],
    'no-console': ['warn'],
    'no-restricted-syntax': [
      'error',
      {
        selector: 'TemplateLiteral',
        message: 'Use explicit string concatenation instead of template-literal strings.',
      },
    ],
    '@stylistic/no-non-null-assertion': ['off'],
    '@stylistic/comma-spacing': ['error'],
    '@stylistic/no-multi-spaces': ['warn', {ignoreEOLComments: true}],
    '@stylistic/no-trailing-spaces': ['warn'],
    '@stylistic/lines-between-class-members': ['warn', 'always', {exceptAfterSingleLine: true}],
    '@stylistic/explicit-function-return-type': 'off',
    '@stylistic/explicit-module-boundary-types': 'off',
    '@stylistic/member-delimiter-style': ['warn'],
    'no-undef': ['error'],
    'no-unused-vars': ['error'],
    'one-var': ['error', 'never'],
    'init-declarations': ['error', 'always'],
    'no-empty': ['error'],
  },
}];
