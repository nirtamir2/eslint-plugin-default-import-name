import type { TSESLint, TSESTree } from "@typescript-eslint/utils";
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
  while (tag.parent.type === "JSXMemberExpression") {
    tag = tag.parent;
  }
  if (tag.parent.type !== "JSXOpeningElement") {
    return;
  }
  let closing = tag.parent.parent.closingElement?.name;
  while (closing?.type === "JSXMemberExpression") {
    closing = closing.object;
  }
  return closing?.type === "JSXIdentifier" ? closing : undefined;
}

function getReplacement(
  identifier: TSESTree.Identifier | TSESTree.JSXIdentifier,
  name: string,
): string {
  const { parent, range } = identifier;
  if (parent.type === "Property" && parent.shorthand) {
    // A non-computed __proto__ key would set the object's prototype.
    if (identifier.name === "__proto__") return `["__proto__"]: ${name}`;
    return `${identifier.name}: ${name}`;
  }
  if (
    parent.type === "ExportSpecifier" &&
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

function getPreferredName({
  sourceImport,
  fileName,
  importPathRegexToTemplate,
}: {
  sourceImport: string;
  fileName: string;
  importPathRegexToTemplate: ImportPathRegexToTemplateConfig;
}): string {
  const fileNameWithoutExtension = getFileNameWithoutExtension(fileName);

  // Apply importPathRegexToTemplate if provided
  for (const [regex, snippet] of Object.entries(
    importPathRegexToTemplate,
  ).toReversed()) {
    try {
      if (new RegExp(regex).test(sourceImport)) {
        return transformSnippetText(snippet, fileNameWithoutExtension);
      }
    } catch (error) {
      console.warn(`Failed to apply regex pattern: ${regex}`, error);
    }
  }

  return fileNameWithoutExtension;
}

function isShadowed(binding: TSESLint.Scope.Variable, name: string): boolean {
  // Only scopes between a reference and its import can capture the new name.
  return binding.references.some(({ from }) => {
    let scope: TSESLint.Scope.Scope | null = from;
    while (scope && scope !== binding.scope) {
      if (scope.set.has(name)) return true;
      scope = scope.upper;
    }
    return false;
  });
}

function getAvailableName(
  preferredName: string,
  binding: TSESLint.Scope.Variable,
  usedNames: ReadonlySet<string>,
): string {
  let name = preferredName;
  let suffix = 1;
  while (
    name !== binding.name &&
    (usedNames.has(name) || isShadowed(binding, name))
  ) {
    name = `${preferredName}_${suffix}`;
    suffix++;
  }
  return name;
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
    const namesByScope = new Map<TSESLint.Scope.Scope, Set<string>>();

    function getUsedNames(scope: TSESLint.Scope.Scope) {
      let names = namesByScope.get(scope);
      if (!names) {
        names = new Set(scope.set.keys());
        // A new import must not capture references to globals or outer bindings.
        for (const { identifier } of scope.through) {
          names.add(identifier.name);
        }
        namesByScope.set(scope, names);
      }
      return names;
    }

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
          (specifier) => specifier.type === "ImportDefaultSpecifier",
        );
        if (defaultImport == null) {
          return;
        }
        const actualImportName = defaultImport.local.name;

        const preferredName = getPreferredName({
          sourceImport,
          fileName,
          importPathRegexToTemplate,
        });

        if (
          actualImportName === preferredName ||
          !bindingName.test(preferredName) ||
          reservedNames.has(preferredName)
        ) {
          return;
        }
        const [binding] =
          context.sourceCode.getDeclaredVariables(defaultImport);
        if (!binding) return;

        const usedNames = getUsedNames(binding.scope);
        const expectedImportName = getAvailableName(
          preferredName,
          binding,
          usedNames,
        );
        if (actualImportName !== expectedImportName) {
          context.report({
            node,
            messageId: "unmatchedDefaultImportName",
            data: {
              fileName,
              actualImportName,
              expectedImportName,
            },
            fix(fixer) {
              const identifiers = new Set<
                TSESTree.Identifier | TSESTree.JSXIdentifier
              >([defaultImport.local]);
              for (const { identifier } of binding.references) {
                identifiers.add(identifier);
                if (identifier.type === "JSXIdentifier") {
                  // A lowercase tag resolves to an intrinsic element in JSX.
                  if (
                    identifier.parent.type === "JSXOpeningElement" &&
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
              // Other imports can be fixed in the same pass.
              usedNames.add(expectedImportName);
              return [...identifiers].flatMap((identifier) => {
                const replacement = fixer.replaceText(
                  identifier,
                  getReplacement(identifier, expectedImportName),
                );
                const { parent } = identifier;
                // Astro adds this attribute node outside the standard JSX types.
                if (
                  parent.type === "JSXExpressionContainer" &&
                  (parent.parent.type as string) === "AstroShorthandAttribute"
                ) {
                  return [
                    fixer.insertTextBefore(parent, `${identifier.name}=`),
                    replacement,
                  ];
                }
                return replacement;
              });
            },
          });
        }
      },
    };
  },
});
