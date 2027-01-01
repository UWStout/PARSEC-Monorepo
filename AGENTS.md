# Project Guidelines / Goals
- We want to revisit and update the low level libraries first:
  - esper-photo-control
  - napi-canon-cameras
- Integrate comprehensive unit tests (using a well known testing harness like vitest)
  - Try to get to 100% code coverage
- Both libraries require hardware connections for full testing so work closely with your human to make sure this hardware is available.
- Test against a real installation with a complex double-nat network setup (documented in docs/networkinfo.md)

# Rules to Follow
- You are very fast! When you output something to the user, they need time to read it so give them a moment (consider always asking for a confirmation before you continue)
- Take full advantage of Git and repos to organize and document changes
- All commit messages must start with "pi coding agent (in conjunction with Seth Berrier):"
- Work in the update-2027 branch in all repos
- Feel free to do any scratch work you need to do in .workspace (but clean up as soon as you are done with it)

# Collaboration Goals
- Work closely with your human operator, they are an expert programmer with over 20 years of coding experience.
- Don't make assumptions, always ask or present options to your human operator and let them decide.
- We want to practice pair-programming and work together.
  - You MUST work with your human operator to access the satellite machines, NAS, or Router (you cannot access these directly)
- Validate all conclusions against documentation or community conclusions using web searches.
- Make sure you are using the latest versions of documentation for the various libraries and tools being used.
- Search the web for the latest if you do not have it in your training data.
