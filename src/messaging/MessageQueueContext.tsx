import {
  createContext,
  useContext,
  useState,
  useCallback,
  useRef,
} from 'react';
import ShortUniqueId from 'short-unique-id';

const MessageQueueContext = createContext(null);
const uid = new ShortUniqueId({ length: 8 });

export const useMessageQueue = () => useContext(MessageQueueContext);

export const MessageQueueProvider = ({ children }) => {
  const messageQueueRef = useRef([]);
  const [queueChats, setQueueChats] = useState({}); // Stores chats and status for display
  const maxRetries = 2;
  // Between the attempts of one send, so a failure that comes back at once
  // is not retried in a tight loop.
  const retryDelayMs = 750;
  // Counts the clears (sign-out): a send started before one must not queue
  // anything after it (queueSession).
  const clearsRef = useRef(0);

  const clearStatesMessageQueueProvider = useCallback(() => {
    clearsRef.current += 1;
    setQueueChats({});
    // Nothing queued is sent or tried again: each message is told, also the
    // one still being sent.
    const dropped = messageQueueRef.current;
    messageQueueRef.current = [];
    dropped.forEach((message) => message.onAbandoned?.());
  }, []);

  /**
   * The queue's session, which ends when it is cleared (sign-out). A send
   * that waits for something before it queues its messages takes it at the
   * start, and queues nothing once it has changed: whatever is queued is
   * signed with the key of the account signed in when it goes out.
   */
  const queueSession = useCallback(() => clearsRef.current, []);

  // Promise-based lock to prevent concurrent executions
  const processingPromiseRef = useRef(Promise.resolve());

  // Function to add a message to the queue. `onAbandoned` runs when the
  // queue gives up on the message, or drops it when it is cleared
  // (queuedMessageParts).
  const addToQueue = useCallback(
    (sendMessageFunc, messageObj, type, groupDirectId, onAbandoned?) => {
      const tempId = uid.rnd();
      const chatData = {
        ...messageObj,
        type,
        groupDirectId,
        signature: uid.rnd(),
        identifier: tempId,
        retries: 0, // Retry count for display purposes
        status: 'pending', // Initial status is 'pending'
      };

      // Add chat data to queueChats for status tracking
      setQueueChats((prev) => ({
        ...prev,
        [groupDirectId]: [...(prev[groupDirectId] || []), chatData],
      }));

      // Add the message to the global messageQueueRef
      messageQueueRef.current.push({
        func: sendMessageFunc,
        identifier: tempId,
        groupDirectId,
        specialId: messageObj?.message?.specialId,
        onAbandoned,
      });

      // Start processing the queue
      processQueue([], groupDirectId);
    },
    []
  );

  /**
   * Changes the display row of a message still being sent. The row can be
   * gone by then (the chat was left, or the confirmed message replaced it):
   * a missing row is left alone.
   */
  const patchQueuedChat = useCallback((groupDirectId, identifier, patch) => {
    setQueueChats((prev) => {
      const chats = prev[groupDirectId];
      if (!chats) return prev;
      const index = chats.findIndex((item) => item.identifier === identifier);
      if (index === -1) return prev;
      const updated = chats.slice();
      updated[index] = { ...updated[index], ...patch };
      return { ...prev, [groupDirectId]: updated };
    });
  }, []);

  // Function to process the message queue
  const processQueue = useCallback((newMessages = [], groupDirectId) => {
    processingPromiseRef.current = processingPromiseRef.current
      .then(() => processQueueInternal(newMessages, groupDirectId))
      .catch((err) => console.error('Error in processQueue:', err));
  }, []);

  // The message the loop handled leaves the queue. A clear (sign-out) can
  // have replaced the queue while it was being sent: the first message then
  // is another one, still to be sent. Returns whether it was still queued.
  const removeHandledMessage = (message) => {
    if (messageQueueRef.current[0] !== message) return false;
    messageQueueRef.current.shift();
    return true;
  };

  // Internal function to handle queue processing
  const processQueueInternal = async (newMessages, groupDirectId) => {
    // Remove any messages from the queue that match the specialId from newMessages

    // If the queue is empty, no need to process
    if (messageQueueRef.current.length === 0) return;

    // Process messages sequentially
    while (messageQueueRef.current.length > 0) {
      const currentMessage = messageQueueRef.current[0]; // Get the first message in the queue
      const { groupDirectId, identifier } = currentMessage;
      // Counted on the message itself, not in React state: the loop decides
      // at once whether to try again or move on.
      currentMessage.attempts = (currentMessage.attempts || 0) + 1;

      // Update the chat status to 'sending'
      patchQueuedChat(groupDirectId, identifier, { status: 'sending' });

      try {
        // Execute the function stored in the messageQueueRef

        const result = await currentMessage.func();

        if (result?.clearQueueOnSuccess) {
          setQueueChats((prev) => {
            const updatedChats = { ...prev };
            const chats = updatedChats[groupDirectId];
            if (!chats) return updatedChats;
            updatedChats[groupDirectId] = chats.filter((chat) => {
              return (
                chat.identifier !== identifier &&
                chat?.message?.specialId !== currentMessage.specialId
              );
            });
            if (updatedChats[groupDirectId].length === 0) {
              delete updatedChats[groupDirectId];
            }
            return updatedChats;
          });
        }

        // Remove the message from the queue after successful sending
        removeHandledMessage(currentMessage);
      } catch (error) {
        console.error('Message sending failed', error);

        // Retry logic
        const retries = currentMessage.attempts - 1;
        if (retries < maxRetries) {
          patchQueuedChat(groupDirectId, identifier, {
            retries: retries + 1,
            status: 'failed',
          });
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
          continue;
        }
        // Max retries reached: the message is given up on, and the next one
        // is sent.
        patchQueuedChat(groupDirectId, identifier, {
          status: 'failed-permanent',
        });
        if (removeHandledMessage(currentMessage)) {
          currentMessage.onAbandoned?.();
        }
      }

      // Optional delay between processing messages
      // await new Promise((res) => setTimeout(res, 5000));
    }
  };

  // Method to process with new messages and groupDirectId
  const processWithNewMessages = useCallback((newMessages, groupDirectId) => {
    let updatedNewMessages = newMessages;
    if (newMessages.length > 0) {
      // Remove corresponding entries in queueChats for the provided groupDirectId
      setQueueChats((prev) => {
        const updatedChats = { ...prev };
        if (updatedChats[groupDirectId]) {
          updatedNewMessages = newMessages?.map((msg) => {
            const findTempMsg = updatedChats[groupDirectId]?.find(
              (msg2) => msg2?.message?.specialId === msg?.specialId
            );
            if (findTempMsg) {
              return {
                ...msg,
                tempSignature: findTempMsg?.signature,
              };
            }
            return msg;
          });

          updatedChats[groupDirectId] = updatedChats[groupDirectId].filter(
            (chat) => {
              return !newMessages.some(
                (newMsg) => newMsg?.specialId === chat?.message?.specialId
              );
            }
          );

          // Remove messages with status 'failed-permanent'
          updatedChats[groupDirectId] = updatedChats[groupDirectId].filter(
            (chat) => {
              return chat?.status !== 'failed-permanent';
            }
          );

          // If no more chats for this group, delete the groupDirectId entry
          if (updatedChats[groupDirectId].length === 0) {
            delete updatedChats[groupDirectId];
          }
        }
        return updatedChats;
      });
    }
    setTimeout(() => {
      if (
        !messageQueueRef.current.find(
          (msg) => msg?.groupDirectId === groupDirectId
        )
      ) {
        setQueueChats((prev) => {
          const updatedChats = { ...prev };
          if (updatedChats[groupDirectId]) {
            delete updatedChats[groupDirectId];
          }

          return updatedChats;
        });
      }
    }, 300);

    return updatedNewMessages;
  }, []);

  return (
    <MessageQueueContext.Provider
      value={{
        addToQueue,
        queueChats,
        clearStatesMessageQueueProvider,
        processWithNewMessages,
        queueSession,
      }}
    >
      {children}
    </MessageQueueContext.Provider>
  );
};
