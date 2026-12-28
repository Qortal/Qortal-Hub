import i18n from 'i18next';

/** How Core writes the services of QDN: DOCUMENT, BLOG_POST, MAIL_PRIVATE… */
const SERVICE_NAME = /^[A-Z][A-Z0-9_]*$/;

/**
 * Whether a value is written like the name of a QDN service. By its form and
 * not by a list, so a service that a newer Core adds works here too: the node
 * answers for a name it doesn't know.
 */
export const isServiceName = (service: unknown): service is string =>
  typeof service === 'string' && SERVICE_NAME.test(service);

/**
 * The service as one part of a node address, `/arbitrary/<service>/<name>`.
 * Throws "invalid service name" for anything that isn't a service name.
 */
export const requireServiceName = (service: unknown): string => {
  if (!isServiceName(service)) {
    throw new Error(
      i18n.t('question:message.error.invalid_service', {
        postProcess: 'capitalizeFirstChar',
      })
    );
  }
  return service;
};
