// Agents inside a managed T6 service inherit its home and launcher context; CI has neither.
for (const name of ["T6CODE_HOME", "T6_BOOT_SERVICE_UNIT"]) {
  delete process.env[name];
}
