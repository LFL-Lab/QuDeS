/**
 * Error text helpers for the API client.
 *
 * api/client.js throws a failed request as an Error whose message starts with the HTTP status code ("404 No job").
 * The pages show the message without the code ("No job").
 */

/**
 * Removes a leading status code and the one space after it.
 *
 * @param {string} text An error message.
 * @returns {string} The message without its status code.
 */
export const stripStatus = (text) => text.replace(/^\d+ /, '')

/**
 * Like stripStatus, but any one whitespace character may follow the code.
 *
 * @param {string} text An error message.
 * @returns {string} The message without its status code.
 */
export const stripStatusLoose = (text) => text.replace(/^\d+\s/, '')

/**
 * Returns a failed API call's message without its leading HTTP status code.
 *
 * @param {Error} err The error the API client threw.
 * @returns {string}
 */
export const apiErrorText = (err) => stripStatus(err.message)

/**
 * Returns readable text for anything a promise may reject with: an Error's message, or the value itself as text.
 *
 * @param {*} err The rejection value.
 * @returns {string}
 */
export const anyErrorText = (err) => stripStatus(String(err?.message || err))
