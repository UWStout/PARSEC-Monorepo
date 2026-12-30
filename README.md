# PARSECTools
PARSEC (or Photogrammetry And Reflectometry for Science and Education in the Chippewa valley), is a 120 camera, traditional, human-scale photogrammetry rig installed in the XR Lab at the University of Wisconsin Stout Polytechnic. It was constructed through a generous NSF Major Research Instrumentation grant and is supervised and maintained by computer science program faculty at UW Stout Polytechnic.

This repository is a collection of scripts, tools, and libraries created for managing and controlling this equipment. Many of the sub-directories are repositories themselves (setup as git submodule). This parent repository helps keep them organized and allows them to reference one another and for agentic harnesses to interact with them all simultaneously.

## List of Sub Directories
The currently documented sub-folder are:
- __docs:__ A folder with general information about the equipment in PARSEC, the various sub-projects, and prompts and tools for guiding agentic AI.
- __certificate-generator:__ A couple of scripts for generating TLS certificates to use with the satellite workstations and avoid warnings about self-signed certs when using the canon control client/server setup.


## Sub-Repositories
The folders that contain sub-repositories (as git submodules) are:
  - __esper-photo-control:__ A node.js tool written to simply interacting with the ESPER trigger boxes via UART. It abstracts away the low level protocol for simpler, easy to call functions written entirely in JavaScript.
  - __napi-canon-cameras:__ A node.js wrapper around the official canon EOS SDK for interacting with and controlling cameras connected via USB.
  - __nodejs-canon-control-server:__ A custom RESTful API that employs the ESPER and napi-canon libraries to all full remote control and interrogation of canon cameras connected via USB from simple HTTP(S) API endpoints.
  - __nodejs-canon-control-client:__ A web frontend for the canon-control-server that provides a dashboard for visual status and control over one or more computers with canon cameras attached via USB that are running the canon-control-server software.

Each individual sub-repository has its own documentation (some more than others) so please explore the sub-folders for more info.
