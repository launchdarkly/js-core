import type { EvaluationContext, EvaluationContextValue } from '@openfeature/server-sdk';

import type {
  LDContext,
  LDContextCommon,
  LDLogger,
  LDSingleKindContext,
} from '@launchdarkly/js-sdk-common';

const LDContextBuiltIns: Record<string, string> = {
  name: 'string',
  anonymous: 'boolean',
};

/**
 * Get the value as a string, or undefined if it is not a non-empty string.
 * @param value The value to check.
 * @returns The value as a string, or undefined.
 */
function nonEmptyString(value: EvaluationContextValue | undefined): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Convert attributes, potentially recursively, into appropriate types.
 * @param logger Logger to use if issues are encountered.
 * @param key The key for the attribute.
 * @param value The value of the attribute.
 * @param object Object to place the value in.
 * @param visited Array of objects that have already been visited to detect cycles.
 */
function convertAttributes(
  logger: LDLogger,
  key: string,
  value: any,
  object: any,
  visited: any[],
): void {
  if (visited.includes(value)) {
    logger.error(
      'Detected a cycle within the evaluation context. The ' +
        'affected part of the context will not be included in evaluation.',
    );
    return;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      object[key] = null;
      logger.error('Invalid date within the evaluation context. Using null instead.');
    } else {
      object[key] = value.toISOString();
    }
  } else if (typeof value === 'object' && value !== null) {
    object[key] = Array.isArray(value) ? [] : {};
    Object.entries(value).forEach(([objectKey, objectValue]) => {
      convertAttributes(logger, objectKey, objectValue, object[key], [...visited, value]);
    });
  } else {
    object[key] = value;
  }
}

/**
 * Translate the common part of a context. This could either be the attributes
 * of a single context, or it could be the attributes of a nested context
 * in a multi-context.
 * @param logger Logger to use if issues are encountered.
 * @param inCommon The source context information. Could be an EvaluationContext, or a value
 * within an Evaluation context.
 * @param inTargetingKey The targetingKey, either it or the key may be used.
 * @returns A populated common context.
 */
function translateContextCommon(
  logger: LDLogger,
  inCommon: Record<string, EvaluationContextValue>,
  inTargetingKey: string | undefined,
): LDContextCommon {
  const keyAttr = inCommon.key;
  // An empty key is treated the same as an absent one.
  const targetingKey = nonEmptyString(inTargetingKey);
  const keyFromAttr = nonEmptyString(keyAttr);
  const finalKey = targetingKey ?? keyFromAttr;

  if (keyAttr != null && typeof keyAttr !== 'string') {
    logger.warn("A non-string 'key' attribute was provided.");
  }

  if (keyFromAttr != null && targetingKey != null) {
    logger.warn(
      "The EvaluationContext contained both a 'targetingKey' and a 'key' attribute. The" +
        " 'key' attribute will be discarded.",
    );
  }

  if (finalKey == null) {
    logger.error(
      "The EvaluationContext must contain either a 'targetingKey' or a 'key' and the " +
        'type must be a string.',
    );
  }

  const convertedContext: LDContextCommon = { key: finalKey as string };
  Object.entries(inCommon).forEach(([key, value]) => {
    if (key === 'targetingKey' || key === 'key' || key === 'kind') {
      return;
    }
    if (key === 'privateAttributes') {
      if (!Array.isArray(value)) {
        logger.error("The attribute 'privateAttributes' must be an array");
        return;
      }

      const privateAttributes = value.filter((item): item is string => typeof item === 'string');
      if (privateAttributes.length !== value.length) {
        logger.error("'privateAttributes' must be an array of only string values");
      }

      if (privateAttributes.length) {
        // eslint-disable-next-line no-underscore-dangle
        convertedContext._meta = { privateAttributes };
      }
    } else if (key in LDContextBuiltIns) {
      if (typeof value === LDContextBuiltIns[key]) {
        (convertedContext as any)[key] = value;
      } else {
        logger.error(`The attribute '${key}' must be of type ${LDContextBuiltIns[key]}`);
      }
    } else {
      convertAttributes(logger, key, value, convertedContext, [inCommon]);
    }
  });

  return convertedContext;
}

/**
 * Convert an OpenFeature evaluation context into an LDContext.
 * @param logger Logger to use when warnings or errors are encountered during translation.
 * @param evalContext The OpenFeature evaluation context to translate.
 * @returns An LDContext based on the evaluation context.
 */
export function translateContext(logger: LDLogger, evalContext: EvaluationContext): LDContext {
  let finalKind = 'user';

  // A multi-context.
  if (evalContext.kind === 'multi') {
    return Object.entries(evalContext).reduce(
      (acc: any, [key, value]: [string, EvaluationContextValue]) => {
        if (key === 'kind') {
          acc.kind = value;
        } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
          const valueRecord = value as Record<string, EvaluationContextValue>;
          acc[key] = translateContextCommon(
            logger,
            valueRecord,
            valueRecord.targetingKey as string,
          );
        } else {
          logger.warn('Top level attributes in a multi-kind context should be Structure types.');
        }
        return acc;
      },
      {},
    );
  }
  if (evalContext.kind !== undefined && typeof evalContext.kind === 'string') {
    finalKind = evalContext.kind;
  } else if (evalContext.kind !== undefined && typeof evalContext.kind !== 'string') {
    logger.error("Specified 'kind' of context was not a string.");
  }

  const convertedContext: LDContext = {
    kind: finalKind,
    ...translateContextCommon(logger, evalContext, evalContext.targetingKey),
  } as LDSingleKindContext;

  return convertedContext;
}
