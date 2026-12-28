/** Something loaded the first time it's needed and kept from then on. A load
 *  that fails is forgotten, so the next use tries again. */
export function lazy<T>(load: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  const self = {
    /** What was loaded, once it has been. */
    value: undefined as T | undefined,
    load(): Promise<T> {
      pending ??= load().then(
        (value) => (self.value = value),
        (error: unknown) => {
          pending = undefined;
          throw error;
        },
      );
      return pending;
    },
  };
  return self;
}
