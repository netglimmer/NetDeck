import globals from './build/tools/lint/node_modules/globals/index.js';

/* 渲染层各脚本共享同一全局作用域；这些名字由其它文件挂到 window 上。 */
const rendererShared = {
  MOCK: 'readonly',
  IPOP_PAGES: 'readonly',
  IPOP_NAV: 'readonly',
  IPOP: 'writable',
  IPOP_FRAME: 'readonly',
  Pages: 'writable',
  Charts: 'writable',
  ICONS: 'readonly',
  icon: 'readonly',
  lanIM_messages: 'writable',
  lanIM_messagesFor: 'writable',
  NetDeckSpeedtestSummary: 'writable',
  NETDECK_VERSION: 'readonly',
  module: 'readonly',
  exports: 'readonly'
};

const correctness = {
  'no-async-promise-executor': 'error',
  'no-compare-neg-zero': 'error',
  'no-cond-assign': ['error', 'except-parens'],
  'no-constant-binary-expression': 'error',
  'no-dupe-args': 'error',
  'no-dupe-keys': 'error',
  'no-duplicate-case': 'error',
  'no-empty-pattern': 'error',
  'no-fallthrough': 'error',
  'no-func-assign': 'error',
  'no-irregular-whitespace': 'error',
  'no-loss-of-precision': 'error',
  'no-misleading-character-class': 'error',
  'no-new-native-nonconstructor': 'error',
  'no-obj-calls': 'error',
  'no-self-assign': 'error',
  'no-setter-return': 'error',
  'no-sparse-arrays': 'error',
  'no-this-before-super': 'error',
  'no-unexpected-multiline': 'error',
  'no-unreachable': 'error',
  'no-unsafe-negation': 'error',
  'no-unsafe-optional-chaining': 'error',
  'no-unused-labels': 'error',
  'no-useless-backreference': 'error',
  'no-useless-catch': 'error',
  'use-isnan': 'error',
  'valid-typeof': ['error', { requireStringLiterals: true }],
  'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],
  'no-redeclare': ['warn', { builtinGlobals: false }]
};

export default [
  {
    ignores: [
      '**/node_modules/**',
      'build/stage/**',
      'build/cache/**',
      'release/**',
      'build/tools/**'
    ]
  },
  {
    files: ['netdeck/js/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: { ...globals.browser, ...rendererShared }
    },
    rules: { ...correctness, 'no-undef': 'error' }
  },
  {
    files: ['netdeck/desktop/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: { ...globals.node }
    },
    rules: { ...correctness, 'no-undef': 'error' }
  }
];
