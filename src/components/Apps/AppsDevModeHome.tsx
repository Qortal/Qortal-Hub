import { useState } from 'react';
import {
  AppCircle,
  AppCircleContainer,
  AppCircleLabel,
  AppLibrarySubTitle,
  AppsContainer,
} from './Apps-styles';
import { Buffer } from 'buffer';
import {
  Avatar,
  Box,
  Button,
  ButtonBase,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Input,
  useTheme,
} from '@mui/material';
import { Add } from '@mui/icons-material';
import { getBaseApiReact } from '../../App';
import { executeEvent } from '../../utils/events';
import { Spacer } from '../../common/Spacer';
import { useModal } from '../../hooks/useModal.tsx';
import { createEndpoint, isUsingLocal } from '../../background/background.ts';
import ShortUniqueId from 'short-unique-id';
import swaggerSVG from '../../assets/svgs/swagger.svg';
import { useTranslation } from 'react-i18next';
import {
  getDefaultLocalNodeUrl,
  LOCALHOST,
} from '../../constants/constants.ts';
import {
  devServerDomainAtom,
  devServerPortAtom,
  infoSnackGlobalAtom,
  openSnackGlobalAtom,
} from '../../atoms/global.ts';
import { useAtom } from 'jotai';
import { Label } from '../../styles/App-styles.ts';
import { startDevProxy } from './devProxyStart';

const uid = new ShortUniqueId({ length: 8 });

export const AppsDevModeHome = ({
  setMode,
  myApp,
  myWebsite,
  availableQapps,
  myName,
}) => {
  const [domain, setDomain] = useAtom(devServerDomainAtom);
  const [port, setPort] = useAtom(devServerPortAtom);
  const [selectedPreviewFile, setSelectedPreviewFile] = useState(null);
  const theme = useTheme();
  const { t } = useTranslation(['auth', 'core', 'group', 'question']);
  const { isShow, onCancel, onOk, show, message } = useModal();
  const [openSnackGlobal, setOpenSnackGlobal] = useAtom(openSnackGlobalAtom);
  const [infoSnackCustom, setInfoSnackCustom] = useAtom(infoSnackGlobalAtom);

  const handleSelectFile = async (existingFilePath) => {
    const filePath = existingFilePath || (await window.electron.selectFile());
    if (filePath) {
      const content = await window.electron.readFile(filePath);
      return { buffer: content, filePath };
    } else {
      console.log('No file selected.');
    }
  };

  const handleSelectDirectry = async (existingDirectoryPath) => {
    const { buffer, directoryPath } =
      await window.electron.selectAndZipDirectory(existingDirectoryPath);
    if (buffer) {
      return { buffer, directoryPath };
    } else {
      console.log('No file selected.');
    }
  };

  const addDevModeApp = async () => {
    try {
      const usingLocal = await isUsingLocal();
      if (!usingLocal) {
        setOpenSnackGlobal(true);

        setInfoSnackCustom({
          type: 'error',
          message: t('core:message.generic.devmode_local_node', {
            postProcess: 'capitalizeFirstChar',
          }),
        });
        return;
      }
      const { portVal, domainVal } = await show({
        message: '',
        publishFee: '',
      });
      const framework = domainVal + ':' + portVal;
      const proxy = await startDevProxy(framework);
      if (proxy.kind !== 'started') {
        setOpenSnackGlobal(true);
        setInfoSnackCustom({
          type: 'error',
          message:
            proxy.kind === 'needs_local_node'
              ? t('core:message.generic.devmode_local_node', {
                  postProcess: 'capitalizeFirstChar',
                })
              : proxy.kind === 'needs_api_key'
                ? t('core:message.error.devmode_server_needs_api_key', {
                    postProcess: 'capitalizeFirstChar',
                  })
                : t('core:message.error.devmode_server_failed', {
                    detail: proxy.detail,
                    postProcess: 'capitalizeFirstChar',
                  }),
        });
        return;
      }
      executeEvent('appsDevModeAddTab', {
        data: {
          url: 'http://' + LOCALHOST + ':' + proxy.port,
        },
      });
    } catch (error) {
      // The dialog's Close lands here: show() rejects with { isCanceled: true }.
      // startDevProxy never throws; its failures are shown above.
      console.log(error);
    }
  };

  const addPreviewApp = async (isRefresh, existingFilePath, tabId) => {
    try {
      const usingLocal = await isUsingLocal();
      if (!usingLocal) {
        setOpenSnackGlobal(true);
        setInfoSnackCustom({
          type: 'error',
          message: t('core:message.generic.devmode_local_node', {
            postProcess: 'capitalizeFirstChar',
          }),
        });
        return;
      }
      if (!myName) {
        setOpenSnackGlobal(true);
        setInfoSnackCustom({
          type: 'error',
          message: t('core:message.generic.name_preview', {
            postProcess: 'capitalizeFirstChar',
          }),
        });
        return;
      }

      const { buffer, filePath } = await handleSelectFile(existingFilePath);

      if (!buffer) {
        setOpenSnackGlobal(true);
        setInfoSnackCustom({
          type: 'error',
          message: t('core:message.generic.select_file', {
            postProcess: 'capitalizeFirstChar',
          }),
        });
        return;
      }

      const postBody = Buffer.from(buffer).toString('base64');
      const endpoint = await createEndpoint(
        `/arbitrary/APP/${myName}/zip?preview=true`
      );
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
        },
        body: postBody,
      });

      if (!response?.ok) throw new Error('Invalid zip');
      const previewPath = await response.text();
      if (tabId) {
        executeEvent('appsDevModeUpdateTab', {
          data: {
            url: getBaseApiReact() + previewPath,
            isPreview: true,
            filePath,
            refreshFunc: (tabId) => {
              addPreviewApp(true, filePath, tabId);
            },
            tabId,
          },
        });
        return;
      }
      executeEvent('appsDevModeAddTab', {
        data: {
          url: getBaseApiReact() + previewPath,
          isPreview: true,
          filePath,
          refreshFunc: (tabId) => {
            addPreviewApp(true, filePath, tabId);
          },
        },
      });
    } catch (error) {
      console.error(error);
    }
  };

  const addPreviewAppWithDirectory = async (isRefresh, existingDir, tabId) => {
    try {
      const usingLocal = await isUsingLocal();
      if (!usingLocal) {
        setOpenSnackGlobal(true);
        setInfoSnackCustom({
          type: 'error',
          message: t('core:message.generic.devmode_local_node', {
            postProcess: 'capitalizeFirstChar',
          }),
        });
        return;
      }
      if (!myName) {
        setOpenSnackGlobal(true);
        setInfoSnackCustom({
          type: 'error',
          message: t('core:message.generic.name_preview', {
            postProcess: 'capitalizeFirstChar',
          }),
        });
        return;
      }

      const { buffer, directoryPath } = await handleSelectDirectry(existingDir);

      if (!buffer) {
        setOpenSnackGlobal(true);
        setInfoSnackCustom({
          type: 'error',
          message: t('core:message.generic.select_file', {
            postProcess: 'capitalizeFirstChar',
          }),
        });
        return;
      }

      const postBody = Buffer.from(buffer).toString('base64');
      const endpoint = await createEndpoint(
        `/arbitrary/APP/${myName}/zip?preview=true`
      );
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
        },
        body: postBody,
      });

      if (!response?.ok)
        throw new Error(
          t('core:message.error.invalid_zip', {
            postProcess: 'capitalizeFirstChar',
          })
        );
      const previewPath = await response.text();

      if (tabId) {
        executeEvent('appsDevModeUpdateTab', {
          data: {
            url: getBaseApiReact() + previewPath,
            isPreview: true,
            directoryPath,
            refreshFunc: (tabId) => {
              addPreviewAppWithDirectory(true, directoryPath, tabId);
            },
            tabId,
          },
        });
        return;
      }
      executeEvent('appsDevModeAddTab', {
        data: {
          url: getBaseApiReact() + previewPath,
          isPreview: true,
          directoryPath,
          refreshFunc: (tabId) => {
            addPreviewAppWithDirectory(true, directoryPath, tabId);
          },
        },
      });
    } catch (error) {
      console.error(error);
    }
  };

  return (
    <>
      <AppsContainer
        sx={{
          justifyContent: 'flex-start',
        }}
      >
        <AppLibrarySubTitle
          sx={{
            fontSize: '30px',
          }}
        >
          {t('core:devmode_apps', { postProcess: 'capitalizeFirstChar' })}
        </AppLibrarySubTitle>
      </AppsContainer>

      <Spacer height="45px" />

      <AppsContainer
        sx={{
          gap: '75px',
          justifyContent: 'flex-start',
        }}
      >
        <ButtonBase
          onClick={() => {
            addDevModeApp();
          }}
        >
          <AppCircleContainer
            sx={{
              gap: '10px',
            }}
          >
            <AppCircle>
              <Add>+</Add>
            </AppCircle>

            <AppCircleLabel>
              {t('core:server', { postProcess: 'capitalizeFirstChar' })}
            </AppCircleLabel>
          </AppCircleContainer>
        </ButtonBase>

        <ButtonBase
          onClick={() => {
            addPreviewApp();
          }}
        >
          <AppCircleContainer
            sx={{
              gap: '10px',
            }}
          >
            <AppCircle>
              <Add>+</Add>
            </AppCircle>

            <AppCircleLabel>
              {t('core:zip', { postProcess: 'capitalizeFirstChar' })}
            </AppCircleLabel>
          </AppCircleContainer>
        </ButtonBase>

        <ButtonBase
          onClick={() => {
            addPreviewAppWithDirectory();
          }}
        >
          <AppCircleContainer
            sx={{
              gap: '10px',
            }}
          >
            <AppCircle>
              <Add>+</Add>
            </AppCircle>

            <AppCircleLabel>
              {t('core:directory', { postProcess: 'capitalizeFirstChar' })}
            </AppCircleLabel>
          </AppCircleContainer>
        </ButtonBase>

        <ButtonBase
          onClick={() => {
            executeEvent('appsDevModeAddTab', {
              data: {
                service: 'APP',
                name: 'Q-Sandbox',
                tabId: uid.rnd(),
              },
            });
          }}
        >
          <AppCircleContainer
            sx={{
              gap: '10px',
            }}
          >
            <AppCircle>
              <Avatar
                sx={{
                  height: '42px',
                  width: '42px',
                  '& img': {
                    objectFit: 'fill',
                  },
                }}
                alt={t('core:q_apps.q_sandbox', {
                  postProcess: 'capitalizeFirstChar',
                })}
                src={`${getBaseApiReact()}/arbitrary/THUMBNAIL/Q-Sandbox/qortal_avatar?async=true`}
              >
                <img
                  style={{
                    width: '31px',
                    height: 'auto',
                  }}
                  alt="center-icon"
                />
              </Avatar>
            </AppCircle>

            <AppCircleLabel>
              {t('core:q_apps.q_sandbox', {
                postProcess: 'capitalizeFirstChar',
              })}
            </AppCircleLabel>
          </AppCircleContainer>
        </ButtonBase>

        <ButtonBase
          onClick={() => {
            executeEvent('appsDevModeAddTab', {
              data: {
                url: getDefaultLocalNodeUrl(),
                isPreview: false,
                customIcon: swaggerSVG,
              },
            });
          }}
        >
          <AppCircleContainer
            sx={{
              gap: '10px',
            }}
          >
            <AppCircle>
              <Avatar
                sx={{
                  height: '42px',
                  width: '42px',
                  '& img': {
                    objectFit: 'fill',
                  },
                }}
                alt={t('core:api', {
                  postProcess: 'capitalizeAll',
                })}
                src={swaggerSVG}
              >
                <img
                  style={{
                    width: '31px',
                    height: 'auto',
                  }}
                  alt="center-icon"
                />
              </Avatar>
            </AppCircle>

            <AppCircleLabel>
              {t('core:api', {
                postProcess: 'capitalizeAll',
              })}
            </AppCircleLabel>
          </AppCircleContainer>
        </ButtonBase>
      </AppsContainer>

      {isShow && (
        <Dialog
          open={isShow}
          aria-labelledby="alert-dialog-title"
          aria-describedby="alert-dialog-description"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && domain && port) {
              onOk({ portVal: port, domainVal: domain });
            }
          }}
        >
          <DialogTitle
            id="alert-dialog-title"
            sx={{
              textAlign: 'center',
              color: theme.palette.text.primary,
              fontWeight: 'bold',
              opacity: 1,
            }}
          >
            {t('core:action.add_custom_framework', {
              postProcess: 'capitalizeFirstChar',
            })}
          </DialogTitle>

          <DialogContent>
            <Box
              sx={{
                display: 'flex',
                flexDirection: 'column',
                gap: '5px',
              }}
            >
              <Label>
                {t('core:domain', {
                  postProcess: 'capitalizeFirstChar',
                })}
              </Label>

              <Input
                placeholder={t('core:domain', {
                  postProcess: 'capitalizeFirstChar',
                })}
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
              />
            </Box>

            <Box
              sx={{
                display: 'flex',
                flexDirection: 'column',
                gap: '5px',
                marginTop: '15px',
              }}
            >
              <Label>
                {t('core:port', {
                  postProcess: 'capitalizeFirstChar',
                })}
              </Label>

              <Input
                placeholder={t('core:port', {
                  postProcess: 'capitalizeFirstChar',
                })}
                value={port}
                onChange={(e) => setPort(e.target.value)}
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && domain && port) {
                    onOk({ portVal: port, domainVal: domain });
                  }
                }}
              />
            </Box>
          </DialogContent>

          <DialogActions>
            <Button variant="contained" onClick={onCancel}>
              {t('core:action.close', {
                postProcess: 'capitalizeFirstChar',
              })}
            </Button>

            <Button
              disabled={!domain || !port}
              variant="contained"
              onClick={() => onOk({ portVal: port, domainVal: domain })}
            >
              {t('core:action.add', {
                postProcess: 'capitalizeFirstChar',
              })}
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </>
  );
};
