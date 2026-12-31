export default {
  name: "pypi",
  title: "PyPI",
  description: "Package metadata from the public Python Package Index (PyPI).",
  baseUrl: "https://pypi.org",
  tools: [
    {
      name: "package",
      description: "Get the latest release version, summary, license, homepage and Python requirement of a Python package on PyPI. Returns name, version, summary, license, home_page and requires_python; returns an error if the package does not exist.",
      path: "/pypi/{name}/json",
      params: {
        name: { type: "string", required: true, description: "Python package name, e.g. 'requests'" },
      },
      pick: "info",
      fields: ["name", "version", "summary", "license", "home_page", "requires_python"],
    },
  ],
};
