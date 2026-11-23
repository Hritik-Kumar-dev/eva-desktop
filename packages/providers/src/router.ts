// Deterministic model routing. The chosen model and the reason are always
// reported so the UI can show which model ran a task.

import { EvaError, type ModelRole, type ModelRoles } from '@eva/shared';
import type { ProviderAdapter, ProviderConfig, RouteRequest, RouteResult } from './types.js';

export interface RegisteredProvider {
  config: ProviderConfig;
  adapter: ProviderAdapter;
}

export interface RouterOptions {
  providers: RegisteredProvider[];
  roles: ModelRoles;
  /** When false, cloud providers are never selected. */
  allowCloud: boolean;
}

export class ModelRouter {
  private providers: RegisteredProvider[];
  private roles: ModelRoles;
  private allowCloud: boolean;

  constructor(options: RouterOptions) {
    this.providers = options.providers;
    this.roles = options.roles;
    this.allowCloud = options.allowCloud;
  }

  update(options: Partial<RouterOptions>): void {
    if (options.providers) this.providers = options.providers;
    if (options.roles) this.roles = options.roles;
    if (options.allowCloud !== undefined) this.allowCloud = options.allowCloud;
  }

  list(): RegisteredProvider[] {
    return [...this.providers];
  }

  get(providerId: string): RegisteredProvider | undefined {
    return this.providers.find((provider) => provider.config.id === providerId);
  }

  private assertUsable(provider: RegisteredProvider, model: string): RouteResult {
    if (!provider.config.enabled) {
      throw new EvaError('provider_misconfigured', `Provider "${provider.config.label}" is disabled`);
    }
    if (provider.config.cloud && !this.allowCloud) {
      throw new EvaError(
        'provider_misconfigured',
        `Cloud provider "${provider.config.label}" is disabled in settings`,
        { hint: 'Enable cloud providers or select a local model.' }
      );
    }
    return {
      provider: provider.adapter,
      providerId: provider.config.id,
      model,
      role: 'main',
      reason: '',
    };
  }

  select(request: RouteRequest = {}): RouteResult {
    if (request.model) {
      const provider = request.providerId
        ? this.get(request.providerId)
        : this.providers.find(
            (candidate) => candidate.config.enabled && candidate.config.models.includes(request.model!)
          ) ?? this.mainProvider(request.providerId);

      if (!provider) {
        throw new EvaError('provider_misconfigured', `No provider is configured for model ${request.model}`);
      }
      const result = this.assertUsable(provider, request.model);
      return {
        ...result,
        role: request.role ?? 'main',
        reason: `Explicit model selection: ${request.model}`,
      };
    }

    const role: ModelRole =
      request.requiresVision
        ? 'vision'
        : request.role ?? (request.complexity === 'simple' ? 'fast' : 'main');

    const mapped = this.roles[role];

    if (!mapped) {
      if (role === 'vision') {
        throw new EvaError(
          'provider_misconfigured',
          'A vision model is required for this request but none is configured',
          { hint: 'Assign a vision-capable model in Settings → Models.' }
        );
      }
      if (role === 'fast' || role === 'embedding') {
        const fallback = this.mainProvider();
        if (!fallback) {
          throw new EvaError('provider_misconfigured', 'No AI provider is configured');
        }
        const result = this.assertUsable(fallback, fallback.adapter.model);
        return {
          ...result,
          role: 'main',
          reason: `No ${role} model configured; using the main model`,
        };
      }
      throw new EvaError('provider_misconfigured', 'No main model is configured', {
        hint: 'Add a provider and assign a main model in Settings.',
      });
    }

    const provider = this.get(mapped.providerId);
    if (!provider) {
      throw new EvaError(
        'provider_misconfigured',
        `The ${role} model points at a provider that no longer exists`
      );
    }

    const result = this.assertUsable(provider, mapped.model);
    return {
      ...result,
      role,
      reason:
        role === 'fast'
          ? `Simple request routed to the fast model (${mapped.model})`
          : role === 'vision'
            ? `Vision request routed to the vision model (${mapped.model})`
            : `Task routed to the ${role} model (${mapped.model})`,
    };
  }

  private mainProvider(preferredId?: string): RegisteredProvider | undefined {
    if (preferredId) {
      const preferred = this.get(preferredId);
      if (preferred) return preferred;
    }
    const main = this.roles.main;
    const mapped = main ? this.get(main.providerId) : undefined;
    if (mapped) return mapped;
    return this.providers.find((provider) => provider.config.enabled && !provider.config.cloud)
      ?? this.providers.find((provider) => provider.config.enabled);
  }
}
