import type { TSESLint, TSESTree } from "@typescript-eslint/utils";
import { AST_NODE_TYPES, AST_TOKEN_TYPES } from "@typescript-eslint/utils";
import reservedIdentifiers from "reserved-identifiers";
import { camelCase, flatCase, pascalCase, snakeCase } from "scule";
import { evaluateStringTemplate } from "../string-template-parser";
import { createEslintRule } from "../utils";

type ImportPathRegexToTemplateConfig = Record<string, string>;

export const RULE_NAME = "default-import-name";
export type MessageIds = "unmatchedDefaultImportName";
export type Options =
  | [
      {
        ignoredSourceRegexes?: Array<string>;
        importPathRegexToTemplate?: ImportPathRegexToTemplateConfig;
      },
    ]
  | [];

const reservedNames = reservedIdentifiers();
const intrinsicTag = /^[a-z]/u;
const bindingName = /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u;

// Some scope managers only record a JSX reference for the opening tag.
function getClosingReference(identifier: TSESTree.JSXIdentifier) {
  let tag: TSESTree.JSXIdentifier | TSESTree.JSXMemberExpression = identifier;
  while (tag.parent.type === AST_NODE_TYPES.JSXMemberExpression) {
    tag = tag.parent;
  }
  if (tag.parent.type !== AST_NODE_TYPES.JSXOpeningElement) {
    return;
  }
  let closing = tag.parent.parent.closingElement?.name;
  while (closing?.type === AST_NODE_TYPES.JSXMemberExpression) {
    closing = closing.object;
  }
  return closing?.type === AST_NODE_TYPES.JSXIdentifier ? closing : undefined;
}

function getReplacement(
  identifier: TSESTree.Identifier | TSESTree.JSXIdentifier,
  name: string,
): string {
  const { parent, range } = identifier;
  if (parent.type === AST_NODE_TYPES.Property && parent.shorthand) {
    return `${identifier.name}: ${name}`;
  }
  if (
    parent.type === AST_NODE_TYPES.ExportSpecifier &&
    parent.exported.range[0] === range[0]
  ) {
    return `${name} as ${identifier.name}`;
  }
  return name;
}

function shouldIgnoreFile({
  sourceImport,
  ignoredSourceRegexes,
}: {
  sourceImport: string;
  ignoredSourceRegexes: Set<string>;
}): boolean {
  return [...ignoredSourceRegexes.values()].some((regex) => {
    try {
      return new RegExp(regex).test(sourceImport);
    } catch (error) {
      console.warn(`Invalid regex pattern: ${regex}`, error);
      return false;
    }
  });
}

export const defaultImportPathToTemplateConfig: ImportPathRegexToTemplateConfig =
  {
    // CSS files with query parameters (e.g., ?url, /url)
    ".*\\.css([?/].*)?$": "styles",
    // Default mapping for files with kebab-case
    ".*/[a-z0-9]+(-[a-z0-9]+)+(.[a-z0-9]+)?$": "${value|camelcase}",
    // Astro files
    ".*.astro": "${value|pascalcase}",
    // React files
    ".*.tsx": "${value|pascalcase}",
    // CSS files
    ".*.css": "styles",
    // SVG files
    ".*.svg": "${value|camelcase}Src",
    // React SVGR
    ".*\.svg\?.*react.*$": "${value|pascalcase}Icon",
    // React SVG Url
    ".*\.svg\?.*url.*$": "${value|camelcase}Url",
  };

export const defaultIgnoredSourceRegexes = [
  /**
   * Third party modules that are not path alias
   * NPM packages don't contain "/" (path separators)
   * and don't start with "~" or "\@" which are common path alias
   */
  "^[^@~/][^/]*$",
  // ignore scoped packages
  "^@[a-zA-Z0-9-_]+\/[a-zA-Z0-9-_.]+$",
  // ignore npm packages with subpath exports (e.g. eslint-plugin-expect-type/configs/recommended)
  "^[^@~./][^/]+/.*$",
];

const pipeFunctions = {
  pascalcase: (val: string) => pascalCase(val),
  camelcase: (val: string) => camelCase(val),
  snakecase: (val: string) => snakeCase(val),
  flatcase: (val: string) => flatCase(val),
  uppercase: (val: string) => val.toUpperCase(),
  lowercase: (val: string) => val.toLowerCase(),
} as const;

function transformSnippetText(snippetText: string, value: string): string {
  try {
    return evaluateStringTemplate(snippetText, { value }, pipeFunctions);
  } catch (error) {
    console.warn(`Failed to transform snippet: ${snippetText}`, error);
    return value;
  }
}

function getFileNameWithoutExtension(fileName: string): string {
  return fileName.includes(".")
    ? fileName.split(".").slice(0, -1).join(".")
    : fileName;
}

function getExpectedImportNameWithoutConflicts({
  context,
  actualImportName,
  sourceImport,
  fileName,
  importPathRegexToTemplate,
}: {
  context: TSESLint.RuleContext<MessageIds, Options>;
  actualImportName: string;
  sourceImport: string;
  fileName: string;
  importPathRegexToTemplate: ImportPathRegexToTemplateConfig;
}): string {
  const fileNameWithoutExtension = getFileNameWithoutExtension(fileName);
  let expectedImportName = fileNameWithoutExtension;

  // Apply importPathRegexToTemplate if provided
  for (const [regex, snippet] of Object.entries(
    importPathRegexToTemplate,
  ).toReversed()) {
    try {
      if (new RegExp(regex).test(sourceImport)) {
        const transformedName = transformSnippetText(
          snippet,
          fileNameWithoutExtension,
        );
        expectedImportName = transformedName;
        break;
      }
    } catch (error) {
      console.warn(`Failed to apply regex pattern: ${regex}`, error);
    }
  }

  // Handle naming conflicts
  const existingVariables = new Set(
    context.sourceCode.ast.tokens
      .filter(
        (token) =>
          (token.type === AST_TOKEN_TYPES.Identifier ||
            token.type === AST_TOKEN_TYPES.JSXIdentifier) &&
          token.value !== actualImportName,
      )
      .map((token) => token.value),
  );

  let newImportName = expectedImportName;
  let suffix = 1;
  while (existingVariables.has(newImportName)) {
    newImportName = `${expectedImportName}_${suffix}`;
    suffix++;
  }
  return newImportName;
}

export default createEslintRule<Options, MessageIds>({
  name: RULE_NAME,
  defaultOptions: [
    {
      importPathRegexToTemplate: defaultImportPathToTemplateConfig,
      ignoredSourceRegexes: defaultIgnoredSourceRegexes,
    },
  ],
  meta: {
    type: "problem",
    docs: {
      url: "https://github.com/nirtamir2/eslint-plugin-default-import-name#readme",
      description: "enforce default imports matching file names",
    },
    fixable: "code",
    schema: [
      {
        type: "object",
        properties: {
          ignoredSourceRegexes: {
            description: "List of regexes to ignore import sources",
            type: "array",
            items: {
              type: "string",
            },
          },
          importPathRegexToTemplate: {
            description:
              "Object mapping import path regex to import name template based on the file name",
            type: "object",
            additionalProperties: {
              type: "string",
            },
          },
        },
      },
    ],
    messages: {
      unmatchedDefaultImportName:
        "Inconsistent naming in '{{fileName}}'. The default import '{{actualImportName}}' does not match the expected '{{expectedImportName}}",
    },
  },

  create(context) {
    const importPathRegexToTemplate = (context.options[0]
      ?.importPathRegexToTemplate ??
      defaultImportPathToTemplateConfig) as ImportPathRegexToTemplateConfig;

    const configExcludedRegexes =
      (context.options[0]?.ignoredSourceRegexes as Array<string> | undefined) ??
      defaultIgnoredSourceRegexes;

    const ignoredSourceRegexes = new Set(configExcludedRegexes);

    return {
      ImportDeclaration(node) {
        const sourceImport = node.source.value;
        if (typeof sourceImport !== "string") {
          return;
        }

        if (
          shouldIgnoreFile({
            sourceImport,
            ignoredSourceRegexes,
          })
        ) {
          return;
        }

        const fileName = sourceImport.split("/").pop();
        if (fileName == null) {
          return;
        }

        const defaultImport = node.specifiers.find(
          (specifier) =>
            specifier.type === AST_NODE_TYPES.ImportDefaultSpecifier,
        );
        if (defaultImport == null) {
          return;
        }
        const actualImportName = defaultImport.local.name;

        const expectedImportName = getExpectedImportNameWithoutConflicts({
          context,
          actualImportName,
          sourceImport,
          fileName,
          importPathRegexToTemplate,
        });

        if (
          actualImportName !== expectedImportName &&
          bindingName.test(expectedImportName) &&
          !reservedNames.has(expectedImportName)
        ) {
          context.report({
            node,
            messageId: "unmatchedDefaultImportName",
            data: {
              fileName,
              actualImportName,
              expectedImportName,
            },
            fix(fixer) {
              const [binding] =
                context.sourceCode.getDeclaredVariables(defaultImport);
              if (!binding) {
                return null;
              }
              const identifiers = new Set<
                TSESTree.Identifier | TSESTree.JSXIdentifier
              >([defaultImport.local]);
              for (const { identifier } of binding.references) {
                identifiers.add(identifier);
                if (identifier.type === AST_NODE_TYPES.JSXIdentifier) {
                  // A lowercase tag resolves to an intrinsic element in JSX.
                  if (
                    identifier.parent.type ===
                      AST_NODE_TYPES.JSXOpeningElement &&
                    intrinsicTag.test(expectedImportName)
                  ) {
                    return null;
                  }
                  const closing = getClosingReference(identifier);
                  if (closing) {
                    identifiers.add(closing);
                  }
                }
              }
              return Array.from(identifiers, (identifier) =>
                fixer.replaceText(
                  identifier,
                  getReplacement(identifier, expectedImportName),
                ),
              );
            },
          });
        }
      },
    };
  },
});
