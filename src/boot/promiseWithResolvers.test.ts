import { expect, it } from 'vitest';
import { installPromiseWithResolversPolyfill } from './promiseWithResolvers';

const promiseConstructor = Promise as PromiseConstructor & {
  withResolvers: () => {
    promise: Promise<number>;
    resolve: (value: number) => void;
    reject: (reason: Error) => void;
  };
};

it('installs working resolvers only when Promise.withResolvers is missing', async () => {
  const existing = promiseConstructor.withResolvers;
  installPromiseWithResolversPolyfill();
  expect(promiseConstructor.withResolvers).toBe(existing);

  const descriptor = Object.getOwnPropertyDescriptor(Promise, 'withResolvers');
  try {
    Reflect.deleteProperty(Promise, 'withResolvers');
    installPromiseWithResolversPolyfill();
    const resolved = promiseConstructor.withResolvers();
    resolved.resolve(42);
    await expect(resolved.promise).resolves.toBe(42);

    const rejected = promiseConstructor.withResolvers();
    const failure = new Error('Failed');
    rejected.reject(failure);
    await expect(rejected.promise).rejects.toBe(failure);
  } finally {
    if (descriptor) Object.defineProperty(Promise, 'withResolvers', descriptor);
    else Reflect.deleteProperty(Promise, 'withResolvers');
  }
});
