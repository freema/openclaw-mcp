import type { InstanceRegistry } from '../../openclaw/registry.js';
import { jsonResponse, errorResponse, type ToolResponse } from '../../utils/response-helpers.js';
import { validateInputIsObject, validateId } from '../../utils/validation.js';

export async function handleOpenclawStatus(
  registry: InstanceRegistry,
  input: unknown
): Promise<ToolResponse> {
  if (!validateInputIsObject(input)) {
    return errorResponse('Invalid input: expected an object');
  }

  let instanceName: string | undefined;
  if (input.instance !== undefined) {
    const instResult = validateId(input.instance, 'instance');
    if (instResult.valid === false) {
      return errorResponse(instResult.error);
    }
    instanceName = instResult.value;
  }

  try {
    const resolved = registry.resolve(instanceName);
    const response = await resolved.client.health();
    const result = jsonResponse({
      ...response,
      instance: resolved.name,
    });
    // An unusable gateway (bad token, disabled endpoint, 5xx) is a failed
    // status check, not a success with "error" buried in the JSON.
    return response.status === 'ok' ? result : { ...result, isError: true };
  } catch (error) {
    return errorResponse(
      error instanceof Error ? error.message : 'Failed to get status from OpenClaw'
    );
  }
}
