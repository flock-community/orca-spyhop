// Lint: naming rules (no cryptic short names) and a few correctness checks. Formatting is prettier's.
import eslintJs from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'

/** Short names that stay allowed: loop indexes, coordinates, ids, and well-known module names. */
const ALLOWED_SHORT_NAMES = ['i', 'j', 'x', 'y', 'dx', 'dy', 'id', 'ok', 'ts', 'fs', 'os', 'to', 'at', 'on', '_']

export default tseslint.config(
  { ignores: ['node_modules/**', '.orca/**', 'docs/**'] },
  eslintJs.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: { ...globals.node, ...globals.browser } },
    rules: {
      'id-length': ['error', { min: 3, properties: 'never', exceptions: ALLOWED_SHORT_NAMES }],
      'id-denylist': [
        'error',
        'sym',
        'cfg',
        'ctx',
        'ent',
        'req',
        'res',
        'tmp',
        'obj',
        'arr',
        'str',
        'num',
        'val',
        'cnt',
        'idx',
        'msg',
        'opt',
        'opts',
        'acc',
        'cur',
        'prev',
        'tok',
        'pos',
        'len',
        'buf'
      ],
      // `{ file: file }` → `{ file }` (the renames left some of these)
      'object-shorthand': ['error', 'properties'],
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
      '@typescript-eslint/ban-ts-comment': 'off'
    }
  }
)
