// Provider discovery can otherwise bypass the fixture HOME.
delete process.env.HOBOTNICA_HOME;
delete process.env.CLAUDEVILLE_GLM_ACP_SESSION_DIR;
// A started server writes daily spend there, not under the fixture HOME.
delete process.env.CLAUDEVILLE_SPEND_DIR;
